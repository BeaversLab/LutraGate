import { ApiError, type AdminApi } from "./api";
import type { KeyCooldownEvent } from "@lutragate/core";

/**
 * 冷却事件订阅生命周期（冷却推送 01）：断流自动重连（指数退避 1s→30s 封顶），
 * 语义性失败永久停止——404/501 = 服务端不支持（worker/旧 server），401/403 =
 * 凭证问题，重连也解决不了。事件经 window CustomEvent 广播（沿用 menu-bar
 * 的 lutragate:* 约定），面板各自监听刷新，不与订阅耦合。
 */

export const KEY_COOLDOWN_EVENT = "lutragate:key-cooldown";

/** 退避序列 ms：正常断流（服务重启/网络抖动）按此重连。 */
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/** 这些错误重连无意义：端点不存在（worker）、明确不支持、凭证无效/无权限。 */
function isPermanent(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.status === 404 || err.status === 501 || err.status === 401 || err.status === 403;
}

export interface KeyEventSubscriptionOptions {
  /** 事件派发口（默认 window.dispatchEvent，测试注入收集）。 */
  dispatch?: (event: CustomEvent<KeyCooldownEvent>) => void;
  /** 重连等待（默认 setTimeout，测试注入免 fake timers）。 */
  sleep?: (ms: number) => Promise<void>;
}

export interface KeyEventSubscription {
  /** 幂等：abort 内部 controller 并让在途 sleep 后的循环退出。 */
  stop(): void;
}

export function startKeyEventSubscription(
  api: AdminApi,
  options: KeyEventSubscriptionOptions = {},
): KeyEventSubscription {
  const dispatch = options.dispatch ?? ((e) => window.dispatchEvent(e));
  const sleep =
    options.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const controller = new AbortController();
  let stopped = false;

  void (async () => {
    let attempt = 0;
    while (!stopped && !controller.signal.aborted) {
      try {
        for await (const event of api.subscribeKeyEvents(controller.signal)) {
          attempt = 0; // 成功收到帧：退避归零（服务恢复正常）。
          dispatch(new CustomEvent(KEY_COOLDOWN_EVENT, { detail: event }));
        }
        // 流正常结束（服务端关闭）：视为可重试断流。
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        if (isPermanent(err)) return; // worker / 旧 server / 无权限：不重连。
      }
      if (stopped || controller.signal.aborted) return;
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
      attempt += 1;
    }
  })();

  return {
    stop() {
      stopped = true;
      controller.abort();
    },
  };
}
