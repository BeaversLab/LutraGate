import { REQUEST_LOG_INSERT_SQL, REQUEST_LOG_RETENTION_SQL, requestLogParams } from "@lutragate/core";
import type { LogSink } from "@lutragate/core";
import type { RequestLogEntry } from "@lutragate/shared";

/**
 * D1-backed LogSink (ticket 08): fire-and-forget inserts into request_log
 * plus a best-effort retention cleanup (default 14 days, spec §3.3). The
 * returned promise never rejects — failures are logged via console.warn so
 * the proxied request is never affected. Returns a Promise so adapters can
 * pass it to ctx.waitUntil.
 */

export const LOG_RETENTION_DAYS = 14;
export const LOG_RETENTION_INTERVAL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export interface D1LogSinkOptions {
  now?: () => number;
  retentionDays?: number;
  retentionIntervalMs?: number;
}

export class D1LogSink implements LogSink {
  private lastPrunedAt = 0;

  constructor(
    private readonly db: D1Database,
    private readonly options: D1LogSinkOptions = {},
  ) {}

  write(entry: RequestLogEntry): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const retentionDays = this.options.retentionDays ?? LOG_RETENTION_DAYS;
    const intervalMs = this.options.retentionIntervalMs ?? LOG_RETENTION_INTERVAL_MS;
    const tasks: Array<Promise<unknown>> = [
      this.db
        .prepare(REQUEST_LOG_INSERT_SQL)
        .bind(...requestLogParams(entry))
        .run(),
    ];
    // 节流清理过期日志（ADR-0006）：避免每次请求多发一条 D1 DELETE 语句。
    if (retentionDays > 0 && (this.lastPrunedAt === 0 || now - this.lastPrunedAt >= intervalMs)) {
      this.lastPrunedAt = now;
      const cutoff = now - retentionDays * DAY_MS;
      tasks.push(this.db.prepare(REQUEST_LOG_RETENTION_SQL).bind(cutoff).run());
    }
    return Promise.all(tasks)
      .then(() => undefined)
      .catch((err) => {
        console.warn("request log write failed silently:", err);
      });
  }
}
