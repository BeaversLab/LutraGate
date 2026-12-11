import m0001 from "../../core/migrations/0001_init.sql?raw";
import m0002 from "../../core/migrations/0002_provider_type.sql?raw";
import m0003 from "../../core/migrations/0003_provider_endpoints.sql?raw";
import m0004 from "../../core/migrations/0004_users_management_tokens.sql?raw";
import m0005 from "../../core/migrations/0005_access_keys_grants.sql?raw";
import m0006 from "../../core/migrations/0006_request_log_attribution.sql?raw";
import m0007 from "../../core/migrations/0007_quota_limits.sql?raw";
import m0008 from "../../core/migrations/0008_access_control.sql?raw";
import m0009 from "../../core/migrations/0009_management_credentials.sql?raw";
import m0010 from "../../core/migrations/0010_credentials_to_key.sql?raw";
import m0011 from "../../core/migrations/0011_log_key_index.sql?raw";
import m0012 from "../../core/migrations/0012_log_error_message.sql?raw";
import m0013 from "../../core/migrations/0013_log_cached_tokens.sql?raw";
import m0014 from "../../core/migrations/0014_log_composite_indexes.sql?raw";

/** 单一迁移源（packages/core/migrations/0001..0014.sql，ADR-0006）。 */
export const ALL_MIGRATIONS = [
  m0001, m0002, m0003, m0004, m0005, m0006, m0007,
  m0008, m0009, m0010, m0011, m0012, m0013, m0014,
] as const;

export const ALL_MIGRATIONS_SQL = ALL_MIGRATIONS.join("\n");
