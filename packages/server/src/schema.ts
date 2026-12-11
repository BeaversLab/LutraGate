import m0001 from "../../core/migrations/0001_init.sql" with { type: "text" };
import m0002 from "../../core/migrations/0002_provider_type.sql" with { type: "text" };
import m0003 from "../../core/migrations/0003_provider_endpoints.sql" with { type: "text" };
import m0004 from "../../core/migrations/0004_users_management_tokens.sql" with { type: "text" };
import m0005 from "../../core/migrations/0005_access_keys_grants.sql" with { type: "text" };
import m0006 from "../../core/migrations/0006_request_log_attribution.sql" with { type: "text" };
import m0007 from "../../core/migrations/0007_quota_limits.sql" with { type: "text" };
import m0008 from "../../core/migrations/0008_access_control.sql" with { type: "text" };
import m0009 from "../../core/migrations/0009_management_credentials.sql" with { type: "text" };
import m0010 from "../../core/migrations/0010_credentials_to_key.sql" with { type: "text" };
import m0011 from "../../core/migrations/0011_log_key_index.sql" with { type: "text" };
import m0012 from "../../core/migrations/0012_log_error_message.sql" with { type: "text" };
import m0013 from "../../core/migrations/0013_log_cached_tokens.sql" with { type: "text" };
import m0014 from "../../core/migrations/0014_log_composite_indexes.sql" with { type: "text" };

/**
 * 统一 SQL 迁移执行器（ADR-0006）：静态内嵌 packages/core/migrations/*.sql
 * （与 Cloudflare D1 共享唯一真相源，同时兼容 `bun build --compile` 单二进制，
 * 运行期零磁盘扫描依赖），并通过 schema_migrations 表记录已应用版本。
 *
 * - 新库：严格顺序执行 0001..N，不允许吞错；
 * - 旧库（无 schema_migrations 表但已有业务表）：首次补录时逐条执行并仅容忍
 *   幂等冲突（表/索引/列已存在或已删列），将旧库平滑纳入版本表管理。
 */

export interface MigrateDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
}

const MIGRATIONS: ReadonlyArray<{ name: string; sql: string }> = [
  { name: "0001_init.sql", sql: m0001 },
  { name: "0002_provider_type.sql", sql: m0002 },
  { name: "0003_provider_endpoints.sql", sql: m0003 },
  { name: "0004_users_management_tokens.sql", sql: m0004 },
  { name: "0005_access_keys_grants.sql", sql: m0005 },
  { name: "0006_request_log_attribution.sql", sql: m0006 },
  { name: "0007_quota_limits.sql", sql: m0007 },
  { name: "0008_access_control.sql", sql: m0008 },
  { name: "0009_management_credentials.sql", sql: m0009 },
  { name: "0010_credentials_to_key.sql", sql: m0010 },
  { name: "0011_log_key_index.sql", sql: m0011 },
  { name: "0012_log_error_message.sql", sql: m0012 },
  { name: "0013_log_cached_tokens.sql", sql: m0013 },
  { name: "0014_log_composite_indexes.sql", sql: m0014 },
];

function splitStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isIdempotentLegacyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("already exists") ||
    msg.includes("duplicate column name") ||
    msg.includes("no such column")
  );
}

/**
 * 将数据库迁移到最新 schema（幂等，已应用的迁移不再重复执行）。
 */
export function migrate(db: MigrateDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Set(
    (db.prepare("SELECT name FROM schema_migrations").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  // 历史库（在引入 schema_migrations 前已由旧 DDL/migrate 创建）：首次升级时容忍幂等冲突。
  const hasExistingTables =
    applied.size === 0 &&
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider'")
        .all() as Array<{ name: string }>
    ).length > 0;

  const insertRecord = db.prepare(
    "INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)",
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) continue;
    if (!hasExistingTables) {
      db.exec(migration.sql);
    } else {
      for (const stmt of splitStatements(migration.sql)) {
        try {
          db.exec(stmt);
        } catch (err) {
          if (!isIdempotentLegacyError(err)) throw err;
        }
      }
    }
    insertRecord.run(migration.name, Date.now());
  }
}
