import type { AccessKeyRow, AdminApi, Identity, LogRow, ProviderRow, UserRow } from "./api";

const PAGE_LIMIT = 500;
const MAX_PAGES = 20; // 最多拉取 10,000 条（超出时标记 truncated）

/**
 * 直接从服务端 `/admin/logs` 游标分页拉取时间窗内日志（ADR-0006：废除客户端
 * LogStore 本地镜像，服务端成为唯一真相源）。
 */
export async function fetchLogsWindow(
  api: AdminApi,
  from?: number,
  to?: number,
  maxPages = MAX_PAGES,
): Promise<{ logs: LogRow[]; truncated: boolean }> {
  const logs: LogRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await api.listLogs({ from, to, cursor, limit: PAGE_LIMIT });
    logs.push(...res.logs);
    if (!res.next_cursor || res.logs.length === 0) {
      return { logs, truncated: false };
    }
    cursor = res.next_cursor;
  }
  return { logs, truncated: true };
}

/** Personal views never fetch administrative lists, and scope rows to identity.id. */
export async function loadAnalysisSource(api: AdminApi, identity?: Identity, from?: number, to?: number) {
  if (!identity) {
    const [providers, keys, users, windowRes] = await Promise.all([
      api.listProviders(),
      api.listAccessKeys(),
      api.listUsers(),
      fetchLogsWindow(api, from, to),
    ]);
    return { providers, keys, users, logs: windowRes.logs, truncated: windowRes.truncated };
  }
  if (!identity.id) {
    return {
      providers: [] as ProviderRow[],
      keys: [] as AccessKeyRow[],
      users: [] as UserRow[],
      logs: [] as LogRow[],
      truncated: false,
    };
  }
  const [accessKeys, windowRes] = await Promise.all([
    api.listAccessKeys(),
    fetchLogsWindow(api, from, to),
  ]);
  const own = windowRes.logs.filter((l) => l.user_id === identity.id);
  const models = [...new Set(own.filter((l) => l.provider_id !== null).map((l) => l.upstream_model ?? l.client_model))];
  return {
    providers: models.map((model) => ({
      id: model,
      name: model,
      type: "custom",
      endpoints: {},
      enabled: 1,
      weight: 0,
      cooldown_failure_threshold: 0,
      cooldown_ms: 0,
      created_at: 0,
      updated_at: 0,
    })),
    keys: accessKeys.filter((k) => k.user_id === identity.id),
    users: [{ id: identity.id, name: identity.name ?? "我" }] as UserRow[],
    logs: own.map((l) => ({
      ...l,
      key_id: null,
      provider_id: l.provider_id === null ? null : l.upstream_model ?? l.client_model,
    })),
    truncated: windowRes.truncated,
  };
}
