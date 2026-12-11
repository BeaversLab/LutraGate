import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serveStatic } from "hono/bun";
import type { MiddlewareHandler } from "hono";
import {
  CachedConfigStore,
  createGatewayHandler,
  decryptApiKey,
  handleAdmin,
  importEncryptionKey,
  InMemoryKeyState,
  GATEWAY_VERSION,
  jsonError,
  QuotaLedger,
} from "@lutragate/core";
import type { AdminCredentials, Fetcher, KeyCooldownEvent } from "@lutragate/core";
import { SqliteAdminDb, SqlConfigStore, SqliteLogSink, openDb } from "./db";
import { createKeyEventResponse, KeyEventBus } from "./events";
import { loadEnv, type ServerEnv } from "./env";
import { loadReleaseInfo, type ReleaseInfo } from "./release";

/**
 * Bun + Hono adapter (ticket 09): same routes and shared handlers as the
 * Worker form, backed by bun:sqlite. Verifies the Port abstraction — core
 * runs unmodified on a second runtime.
 */

export interface ServerOptions {
  env?: ServerEnv;
  dbPath?: string;
  /** 发布信息（/version 注入缝，测试用）；缺省读 release-info.json，缺失回退空。 */
  releaseInfo?: ReleaseInfo;
  /**
   * 内置 Web 管理端的静态资产目录（builtin-web 01，注入缝，测试用）。未提供 = 静态
   * 服务关闭（本地开发/纯 API 用法，原行为）；生产入口缺省探测镜像内 admin-ui dist。
   */
  assetsDir?: string | null;
  /** 上游 fetcher 覆盖（冷却推送端到端测试用；缺省原生 fetch）。 */
  fetcher?: Fetcher;
  /** 冷却事件总线覆盖（测试观测用）；缺省每 app 新建。 */
  keyEventBus?: KeyEventBus;
  /** SSE 心跳间隔 ms（冷却推送）；缺省 25s，须远小于 Bun.serve idleTimeout。 */
  sseHeartbeatMs?: number;
}

export function createApp(options: ServerOptions = {}) {
  const env = options.env ?? loadEnv();
  const releaseInfo = options.releaseInfo ?? loadReleaseInfo();
  const db = openDb(options.dbPath ?? env.dbPath);
  const adminDb = new SqliteAdminDb(db);
  const cache = new CachedConfigStore(new SqlConfigStore(adminDb));
  const logSink = new SqliteLogSink(db, { retentionDays: env.logRetentionDays });
  // 配额账本（quota，ADR-0001）：单进程内存计数 + 惰性播种 → Server 形态精确。
  const quota = new QuotaLedger({ db: adminDb });

  let cryptoKeyPromise: Promise<CryptoKey> | null = null;
  // 冷却推送（server 形态专属）：进程内事件总线 + 显式 keyState（此前用网关闭包
  // 内的隐式默认实例）。进入冷却时 ① 把运行时状态镜像写回 provider_key 两列
  // （display-only——调度仍以内存 map 为准，写库只为了让管理端 badge/恢复按钮
  // 可见；只写触发时快照，不做逐失败计数写库）；② 发布 SSE 事件（含失败原因）。
  const keyEventBus = options.keyEventBus ?? new KeyEventBus();
  const keyState = new InMemoryKeyState({
    onCooldown: (keyId, until, detail) => {
      const failures = detail?.failures ?? 0;
      const event: KeyCooldownEvent = {
        type: "key.cooldown",
        key_id: keyId,
        cooldown_until: until,
        failure_count: failures,
        provider_id: detail?.providerId ?? null,
        provider_name: detail?.providerName ?? null,
        key_hint: detail?.keyHint ?? null,
        kind: detail?.kind ?? null,
        status: detail?.status ?? null,
        error: detail?.error ?? null,
      };
      void adminDb
        .run(
          "UPDATE provider_key SET cooldown_until = ?, failure_count = ? WHERE id = ?",
          [until, failures, keyId],
        )
        .catch((err) => console.error("KEY_COOLDOWN_PERSIST_FAILED", err));
      keyEventBus.publish(event);
    },
  });
  // 启动回填未过期冷却态（防重启后 DB 展示「冷却中」但内存 map 为空继续路由）。
  const activeCooldowns = db
    .prepare("SELECT id, cooldown_until FROM provider_key WHERE cooldown_until > ?")
    .all(Date.now()) as Array<{ id: string; cooldown_until: number }>;
  for (const row of activeCooldowns) {
    keyState.seedCooldown(row.id, row.cooldown_until);
  }
  const gateway = createGatewayHandler({
    getConfig: () => cache.getActiveConfig(),
    resolveKey: (key) => {
      cryptoKeyPromise ??= importEncryptionKey(env.encryptionKey).catch((err) => {
        cryptoKeyPromise = null;
        throw err;
      });
      return cryptoKeyPromise.then((cryptoKey) =>
        decryptApiKey(cryptoKey, key.encrypted_key),
      );
    },
    logSink,
    quota,
    keyState,
    fetcher: options.fetcher,
    // 访问控制（access-control 02）：与 admin 面 ALLOWED_IPS 同一语义——
    // TRUST_PROXY=1 时取 XFF 第一跳，否则未知（已设白名单 → 403）。
    clientIp: (request) => clientIpFrom(request, env),
  });

  const adminCredentials = (request: Request): AdminCredentials => ({
    adminToken: env.adminToken,
    allowedIps: env.allowedIps,
    clientIp: clientIpFrom(request, env),
  });

  const app = new Hono();
  // CORS：/admin 与 /admin/* 由 core adminCorsGuard 统一裁决（含 OPTIONS 预检
  // 403 守卫与同源/localhost/tauri 白名单）；其余路径（/v1/*、/health、/version）
  // 放行任意 origin。
  const openCors = cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["x-admin-token", "content-type"],
    maxAge: 86400,
  });
  app.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path === "/admin" || path.startsWith("/admin/")) {
      return next();
    }
    return openCors(c, next);
  });
  // Both forms: Hono's "/admin/*" does not match the bare "/admin" path.
  app.all("/admin", handleAdminRoute);
  app.all("/admin/*", handleAdminRoute);
  // 发布信息与运行时能力声明（公开，同 /health 口径，ADR-0006）。
  app.get("/version", (c) =>
    c.json({
      tag: releaseInfo.tag,
      commit: releaseInfo.commit,
      gateway_version: GATEWAY_VERSION,
      runtime: "server",
      capabilities: {
        sse: true,
        local_tz: true,
      },
    }),
  );

  function handleAdminRoute(c: { req: { raw: Request } }) {
    return handleAdmin(c.req.raw, {
      db: adminDb,
      credentials: adminCredentials(c.req.raw),
      encryptionKey: env.encryptionKey,
      invalidate: () => cache.invalidate(),
      // 冷却推送（server 形态专属；Worker 无此注入 → /admin/events 404）：
      // GET /admin/events 的 SSE 流 + reset_cooldown 同步清运行时冷却 map。
      events: (request) =>
        createKeyEventResponse(keyEventBus, request, { heartbeatMs: options.sseHeartbeatMs }),
      onCooldownReset: (keyId) => keyState.clearCooldown(keyId),
    });
  }

  // 内置 Web 管理端（builtin-web 01，ADR-0004）：同源端出 admin-ui 静态产物。
  // API 优先不变式：/v1、/admin、/version、/health（含未知子路径、编码与重复斜杠
  // 变体）永远先于静态服务与 SPA 回退——回退 index.html 只接住「既非资产也非 API」
  // 的 GET/HEAD 路径。
  if (options.assetsDir !== undefined && options.assetsDir !== null) {
    const assetsRoot = options.assetsDir;
    // 判定前先解码 %XX 并折叠重复斜杠——`/v1%2ffoo`、`//v1/models` 这类变体此前
    // 由 gateway 回 JSON，不能被 SPA 回退变成 index.html。
    const isApiPath = (raw: string) => {
      let p = raw;
      try {
        p = decodeURIComponent(raw);
      } catch {
        // 非法编码：按原样参与前缀判定，不放大。
      }
      p = p.replace(/\/{2,}/g, "/");
      const under = (prefix: string) => p === prefix || p.startsWith(`${prefix}/`);
      // /v1beta 是与 /v1 不同的段（Gemini 原生面），/v1 前缀判定不覆盖它。
      return (
        under("/v1") || under("/v1beta") || under("/admin") || under("/version") || under("/health")
      );
    };
    // guard：API 路径跳过静态层，交给已注册的 admin/version 路由或 gateway 兜底。
    const notApi = (handler: MiddlewareHandler): MiddlewareHandler => (c, next) =>
      isApiPath(c.req.path) ? next() : handler(c, next);
    // 存在的资产文件（serveStatic 未命中时 next() 落到 SPA 回退）。
    app.get("*", notApi(serveStatic({ root: assetsRoot })));
    // SPA 回退：前端路由深链/刷新不 404。
    app.get("*", notApi(serveStatic({ root: assetsRoot, path: "index.html" })));
  }
  app.all("*", (c) => gateway(c.req.raw));
  return app;
}

/**
 * Client IP for the admin allowlist: the first X-Forwarded-For hop when
 * TRUST_PROXY=1 (reverse-proxy deployment), otherwise unknown.
 */
function clientIpFrom(request: Request, env: ServerEnv): string | null {
  if (!env.trustProxy) return null;
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

// Entrypoint: `bun run src/index.ts`
if (import.meta.main) {
  const env = loadEnv();
  // 内置 Web 管理端静态目录：优先 ASSETS_DIR（供单二进制/sidecar 形态挂载
  // Contents/Resources/admin-ui），否则回落仓库/镜像内相对路径；不存在 = 关闭。
  const candidateAssetsDir = env.assetsDir ?? resolve(import.meta.dir, "../../admin-ui/dist");
  const assetsDir = existsSync(candidateAssetsDir) ? candidateAssetsDir : null;
  const app = createApp({ env, assetsDir });
  // 自签名证书 HTTPS（tailnet 不支持 tailscale cert 的部署形态）：给出证书对时启用
  // TLS；Bun 原生接受，WKWebView/浏览器经本机信任 CA 后直接可用，满足 macOS ATS。
  const tls =
    env.tlsCertPath !== null && env.tlsKeyPath !== null
      ? { cert: readFileSync(env.tlsCertPath, "utf8"), key: readFileSync(env.tlsKeyPath, "utf8") }
      : undefined;
  // idleTimeout 60s（Bun 默认 10s 会掐断安静的长连接）：SSE 冷却推送靠 25s 心跳
  // 稳在窗口内；对普通请求仅是空闲回收放宽。全进程统一设置。
  const server = Bun.serve({ port: env.port, fetch: app.fetch, tls, idleTimeout: 60 });
  const shutdown = () => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(
    `lutragate server listening on :${env.port}${tls !== undefined ? " (tls)" : ""} (db: ${env.dbPath})` +
      `${assetsDir !== null ? " (web ui: on)" : " (web ui: off — build admin-ui to enable)"}`,
  );
}
