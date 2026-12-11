/**
 * Key 冷却事件契约（server → admin-ui SSE 推送）：类型定义放 core，使其对
 * Worker / Server / admin-ui 三方可见；生产端只有 Server 形态接线事件总线，
 * Worker 形态不订阅（/admin/events 404）。
 */

/** 失败分类：与 execute-with-retry 的三种失败路径一一对应。 */
export type FailureKind = "http" | "timeout" | "network";

/** 失败现场上下文：由 execute-with-retry 在失败点构造（provider 与 key 身份 + 原因）。 */
export interface FailureContext {
  providerId?: string;
  providerName?: string;
  keyHint?: string;
  kind?: FailureKind;
  /** kind === "http" 时的上游状态码。 */
  status?: number;
  /** 人读摘要，如 "智谱 AI HTTP 502" / "... timed out after 120000ms"。 */
  error?: string;
}

/** FailureContext + 触发冷却时的失败计数（recordFailure 递增后值）。 */
export interface FailureDetail extends FailureContext {
  failures: number;
}

/** SSE `key.cooldown` 帧负载（server → admin-ui），也是前端 window CustomEvent 的 detail。 */
export interface KeyCooldownEvent {
  type: "key.cooldown";
  key_id: string;
  /** 冷却截止（epoch ms）。 */
  cooldown_until: number;
  /** 等于 FailureDetail.failures（触发时快照，非实时计数）。 */
  failure_count: number;
  provider_id: string | null;
  provider_name: string | null;
  key_hint: string | null;
  kind: FailureKind | null;
  status: number | null;
  error: string | null;
}
