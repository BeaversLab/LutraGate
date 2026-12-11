import { Database } from "bun:sqlite";
import type { AdminDb, LogSink, ConfigStore } from "@lutragate/core";
import { SqlConfigStore, REQUEST_LOG_INSERT_SQL, REQUEST_LOG_RETENTION_SQL, requestLogParams } from "@lutragate/core";
import type { RequestLogEntry } from "@lutragate/shared";
import { migrate } from "./schema";

/**
 * bun:sqlite implementations of the core ports (ticket 09): opens (and
 * auto-migrates) the database, and provides the AdminDb / ConfigStore /
 * LogSink used by the shared gateway and admin handlers.
 */

export function openDb(path = "lutragate.db"): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db); // single source of truth: packages/core/migrations/*.sql (ADR-0006)
  return db;
}

/** AdminDb port over bun:sqlite. */
export class SqliteAdminDb implements AdminDb {
  constructor(private readonly db: Database) {}

  async all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as import("bun:sqlite").SQLQueryBindings[])) as T[];
  }

  async run(sql: string, params: unknown[]): Promise<{ changes: number }> {
    const info = this.db.prepare(sql).run(...(params as import("bun:sqlite").SQLQueryBindings[]));
    return { changes: info.changes };
  }

  async batch(statements: ReadonlyArray<{ sql: string; params: unknown[] }>): Promise<void> {
    const tx = this.db.transaction(() => {
      for (const stmt of statements) {
        this.db.prepare(stmt.sql).run(...(stmt.params as import("bun:sqlite").SQLQueryBindings[]));
      }
    });
    tx();
  }
}

export { SqlConfigStore };

/** ConfigStore alias for callers importing from this module. */
export type { ConfigStore };

export const LOG_RETENTION_DAYS = 14;
export const LOG_RETENTION_INTERVAL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/**
 * LogSink port: synchronous SQLite write (microseconds for a local file)
 * returning an already-resolved promise — the gateway handler invokes this
 * fire-and-forget, so the proxy path never waits, and callers that do await
 * (or track via waitUntil) always observe the completed write. (Bun's
 * queueMicrotask defers to the next event-loop tick, which made the write
 * unobservable to awaiters — hence synchronous, not microtask-deferred.)
 * Retention cleanup is throttled (ADR-0006); retentionDays === 0 keeps forever.
 */
export class SqliteLogSink implements LogSink {
  private lastPrunedAt = 0;

  constructor(
    private readonly db: Database,
    private readonly options: {
      now?: () => number;
      retentionDays?: number;
      retentionIntervalMs?: number;
    } = {},
  ) {}

  write(entry: RequestLogEntry): Promise<void> {
    try {
      const now = (this.options.now ?? Date.now)();
      this.db.prepare(REQUEST_LOG_INSERT_SQL).run(
        ...(requestLogParams(entry) as import("bun:sqlite").SQLQueryBindings[]),
      );
      const retentionDays = this.options.retentionDays ?? LOG_RETENTION_DAYS;
      const intervalMs = this.options.retentionIntervalMs ?? LOG_RETENTION_INTERVAL_MS;
      if (retentionDays > 0 && (this.lastPrunedAt === 0 || now - this.lastPrunedAt >= intervalMs)) {
        this.lastPrunedAt = now;
        this.db
          .prepare(REQUEST_LOG_RETENTION_SQL)
          .run(now - retentionDays * DAY_MS);
      }
    } catch (err) {
      console.warn("request log write failed silently:", err);
    }
    return Promise.resolve();
  }
}
