import type { KeyCooldownEvent } from "@lutragate/core";

/**
 * 进程内冷却事件总线 + SSE 端点响应（server 形态专属；Worker 不支持）。
 * 发布方：createApp 构造的 InMemoryKeyState.onCooldown（key 进入冷却时）；
 * 订阅方：GET /admin/events 的每条 SSE 连接。鉴权与角色门在 core handleAdmin
 * 完成，这里只负责帧格式与连接清理。
 */

export type KeyEventHandler = (event: KeyCooldownEvent) => void;

/** 心跳间隔（Bun.serve idleTimeout 60s 内必须持续有字节流动）。 */
export const KEY_EVENT_HEARTBEAT_MS = 25_000;
/** 单进程 SSE 订阅上限，防异常重连耗尽句柄。 */
export const KEY_EVENT_MAX_SUBSCRIBERS = 100;

const encoder = new TextEncoder();

export class KeyEventBus {
  private readonly handlers = new Set<KeyEventHandler>();
  readonly maxSubscribers: number;

  constructor(maxSubscribers = KEY_EVENT_MAX_SUBSCRIBERS) {
    this.maxSubscribers = maxSubscribers;
  }

  get subscriberCount(): number {
    return this.handlers.size;
  }

  get isFull(): boolean {
    return this.handlers.size >= this.maxSubscribers;
  }

  /** 返回退订函数；幂等可重复调用。 */
  subscribe(handler: KeyEventHandler): () => void {
    this.handlers.add(handler);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.handlers.delete(handler);
    };
  }

  /** 镜像给所有订阅者；单个 handler 异常不影响其余（fire-and-forget 语义）。 */
  publish(event: KeyCooldownEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (err) {
        console.error("KEY_EVENT_HANDLER_FAILED", err);
      }
    }
  }
}

export interface KeyEventResponseOptions {
  heartbeatMs?: number;
}

/**
 * 构造 GET /admin/events 的 text/event-stream 响应：开流即发 `: connected`，
 * 之后每个事件一帧（`event: key.cooldown\ndata: <单行 JSON>\n\n`），空闲期
 * 定时发 `: ping` 注释帧。清理双触发：流 cancel()（客户端断开）与
 * request.signal abort；两者都走幂等 cleanup，避免订阅/定时器泄漏。
 */
export function createKeyEventResponse(bus: KeyEventBus, request: Request, options: KeyEventResponseOptions = {}): Response {
  if (bus.isFull) {
    return Response.json(
      { error: { code: "TOO_MANY_SUBSCRIBERS", message: "SSE subscriber limit reached" } },
      { status: 503 },
    );
  }
  const heartbeatMs = options.heartbeatMs ?? KEY_EVENT_HEARTBEAT_MS;
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    unsubscribe?.();
    unsubscribe = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    request.signal.removeEventListener("abort", cleanup);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          // 客户端已断开：流即将走 cancel/abort 清理，这里吞掉即可。
        }
      };
      enqueue(": connected\n\n");
      unsubscribe = bus.subscribe((event) => {
        enqueue(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });
      timer = setInterval(() => enqueue(": ping\n\n"), heartbeatMs);
      request.signal.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
