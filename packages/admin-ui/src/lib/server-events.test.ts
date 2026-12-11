import { describe, expect, it } from "vitest";
import { AdminApi, ApiError, type FetchLike } from "./api";
import { KEY_COOLDOWN_EVENT, startKeyEventSubscription } from "./server-events";
import type { KeyCooldownEvent } from "@lutragate/core";

const opts = { baseUrl: "http://gw.test/", adminToken: "secret" };

/** 可编程 SSE fetcher：每次连接播放一段帧后保持打开（等待 abort）。 */
function scriptedSse(segments: Array<string | Error>): FetchLike {
  let call = 0;
  return async (_url, init) => {
    const index = call++;
    const segment = segments[Math.min(index, segments.length - 1)]!;
    if (segment instanceof Error) throw segment;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(new TextEncoder().encode(segment));
        // 不 close：断流由 stop()/abort 触发。
      },
    });
    init?.signal?.addEventListener("abort", () => {
      // 流已被 reader 锁定 → 经 controller close（body.cancel 会抛 Invalid state）。
      try {
        controller?.close();
      } catch {
        /* 已关 */
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

const frame = (keyId: string) => `event: key.cooldown\ndata: {"type":"key.cooldown","key_id":"${keyId}"}\n\n`;

describe("startKeyEventSubscription", () => {
  it("dispatches a CustomEvent per cooldown frame", async () => {
    const seen: Array<KeyCooldownEvent> = [];
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher: scriptedSse([frame("k1") + frame("k2")]) }), {
      dispatch: (e) => seen.push(e.detail),
    });
    // 等两条帧派发（微任务级等待即可，流是同步 enqueue 的）。
    await new Promise((r) => setTimeout(r, 10));
    sub.stop();
    expect(seen.map((e) => e.key_id)).toEqual(["k1", "k2"]);
  });

  it("reconnects with the backoff ladder after a normal stream end, resetting on success", async () => {
    const sleeps: number[] = [];
    let call = 0;
    const fetcher: FetchLike = async (_url, init) => {
      // 第 0/1 次连接：立即结束（空流 close）→ 重连；第 2 次连上并出帧。
      const n = call++;
      if (n < 2) {
        return new Response(new ReadableStream({ start: (c) => c.close() }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(new TextEncoder().encode(frame("ok")));
          init?.signal?.addEventListener("abort", () => {
            try {
              controller?.close();
            } catch {
              /* 已关 */
            }
          });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const seen: Array<KeyCooldownEvent> = [];
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher }), {
      dispatch: (e) => seen.push(e.detail),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    sub.stop();
    // 两次失败退避 1s→2s；成功出帧后（若再来一轮）归零。
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(seen.map((e) => e.key_id)).toEqual(["ok"]);
  });

  it("caps the backoff at 30s", async () => {
    const sleeps: number[] = [];
    const fetcher: FetchLike = async () =>
      new Response(new ReadableStream({ start: (c) => c.close() }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher }), {
      dispatch: () => undefined,
      // 0ms macrotask 等待：快进退避又把事件循环还给定时器（纯微任务会饿死 stop）。
      sleep: (ms) => {
        sleeps.push(ms);
        return new Promise((r) => setTimeout(r, 0));
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    sub.stop();
    // 退避表依序出现且封顶 30s。
    expect(sleeps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(sleeps[sleeps.length - 1]).toBe(30_000);
  });

  it.each([404, 501, 401, 403])("stops permanently on ApiError %i", async (status) => {
    let call = 0;
    const fetcher: FetchLike = async () => {
      call += 1;
      throw new ApiError(status, "X", "no");
    };
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher }), {
      dispatch: () => undefined,
      sleep: async () => undefined,
    });
    await new Promise((r) => setTimeout(r, 10));
    sub.stop();
    expect(call).toBe(1); // 永久停止：无重连
  });

  it("network errors keep reconnecting", async () => {
    let call = 0;
    const fetcher: FetchLike = async () => {
      call += 1;
      throw new TypeError("fetch failed");
    };
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher }), {
      dispatch: () => undefined,
      sleep: () => new Promise((r) => setTimeout(r, 0)),
    });
    await new Promise((r) => setTimeout(r, 30));
    sub.stop();
    expect(call).toBeGreaterThanOrEqual(3);
  });

  it("stop() aborts the fetch signal so the in-flight stream cancels", async () => {
    let aborted = false;
    const fetcher: FetchLike = async (_url, init) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(new TextEncoder().encode(frame("k1")));
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            try {
              controller?.close();
            } catch {
              /* 已关 */
            }
          });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const sub = startKeyEventSubscription(new AdminApi({ ...opts, fetcher }), { dispatch: () => undefined });
    await new Promise((r) => setTimeout(r, 10));
    sub.stop();
    expect(aborted).toBe(true);
  });

  it("exports the window event name in the lutragate:* convention", () => {
    expect(KEY_COOLDOWN_EVENT).toBe("lutragate:key-cooldown");
  });
});
