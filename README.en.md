# LutraGate

English | [简体中文](README.md)

A self-hosted, OpenAI-compatible multi-provider LLM gateway: it aggregates official API keys from OpenAI / Anthropic / Gemini / DeepSeek / Zhipu / Volcengine / Kimi / Groq and more behind one stable endpoint, with four-protocol passthrough, weighted routing, automatic failover & cooldown, multi-user grants, three-level daily budgets & concurrency fuses, and a built-in same-origin Web admin UI. Designed for personal and family self-hosting.

```
Client / Agent ──/v1/* (4 protocols)──▶ LutraGate Gateway ──▶ Upstream providers (weighted routing, retry & cooldown)
Built-in Web UI (same-origin) ──/admin/* + SSE──▶ Overview / Usage Analysis / Raw Logs / Config & Grants CRUD
Local Menu Bar / Companion ──/admin/usage?today=1 + /admin/events──▶ Lightweight resident monitor (headless API)
```

## Features

- **Four native protocols (zero lossy translation)**: OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), and Gemini native (`/v1beta/models/*:generateContent`), with chunk-by-chunk SSE streaming and cached token accounting (`cached_tokens`).
- **Failover & real-time cooldown**: weighted random routing; automatic channel retry on upstream 5xx / 429 / timeout / network errors; per-provider configurable cooldown thresholds & durations with lazy recovery; Server mode hydrates unexpired cooldowns across restarts and pushes live cooldown events over **SSE `/admin/events`**.
- **Multi-user & strict plane isolation**: mutually exclusive `lgm_` management tokens and `lgk_` access keys stored as SHA-256 hashes (plaintext shown once); per-user upstream key grants converge both routing and `/v1/models`.
- **Quotas, concurrency fuse & access control**:
  - **Three optional daily budget levels** (`access_key` / `user_key_grant` / `provider_key` for tokens & request counts), reset at the gateway's local midnight; rejected requests return `429 RATE_LIMITED_LOCAL` without polluting logs.
  - **Per-key concurrency fuse** (`max_concurrency`) to stop runaway agents from triggering upstream rate-limit bans.
  - **Lifecycle & network controls**: optional expiration and dual-stack CIDR IP allowlists on `lgk_`; expiration and `last_used_at` tracking on `lgm_`.
- **Upstream plan window quotas**: query upstream rolling window usage (`/admin/keys/:id/usage`) for Coding Plan providers (e.g. Zhipu / Volcengine management credentials).
- **Single source of truth observability**: every proxy request logs full metadata (model, provider, attribution, prompt/cached/completion tokens, latency, status, error summary). The Web UI queries the server's SQLite / D1 directly (no client-side database mirroring) with overview charts, deep usage analysis, raw log filtering, and CSV export.
- **Security**: upstream keys are encrypted at rest with WebCrypto AES-GCM and decrypted only at forward time; admin auth uses an explicit `X-Admin-Token` header (no cookies, no CSRF surface) with strict CORS, optional IP allowlists, and Cloudflare Access support.

## Server Deployment

LutraGate supports two deployment forms sharing the same `packages/core` routing engine and `packages/core/migrations` SQL migrations: **Server (first-class, full stateful features)** and **Cloudflare Workers (serverless, $0 hosting entry)**.

### Runtime capability matrix (advertised via `GET /version`)

| Capability | Server (`Bun + SQLite WAL`) | Worker (`Cloudflare Workers + D1`) |
| :--- | :--- | :--- |
| 4-protocol proxy / grants / cooldown / quotas | Full (single-process exact + restart cooldown hydration) | Full (per-isolate singleton) |
| Daily quota timezone (`capabilities.local_tz`) | Gateway local timezone (`true`) | Fixed UTC (`false`) |
| Real-time cooldown push (`capabilities.sse`) | Supported via `/admin/events` SSE (`true`) | Not supported (`false`, UI skips automatically) |
| Log retention | Configurable `LOG_RETENTION_DAYS` (default 14, `0` = keep forever) | Default 14 days (throttled cleanup) |
| Best for | VPS / home server / NAS / local daemon | Zero-rent serverless setup without a VPS |

---

### Option 1: Docker Compose (Recommended, Simplest)

Requires: Docker. Everything after container startup happens in the browser.

```bash
cp .env.example .env
# Edit .env: set ADMIN_TOKEN (bootstrap only) and ENCRYPTION_KEY (openssl rand -base64 32)
# Optional: LOG_RETENTION_DAYS=90 (0 = keep request logs forever)
docker compose up -d --build
```

Open <http://localhost:8787>:

1. Click **"First-time setup"**, paste `ADMIN_TOKEN` from `.env`, and create the first administrator;
2. Copy and save the `lgm_` management token (**shown only once**);
3. Configure providers, keys, model mappings, users, grants, and `lgk_` access keys in the browser.

```bash
curl http://localhost:8787/health    # health check
curl http://localhost:8787/version   # version & runtime capabilities
```

Data lives in a single SQLite WAL database (`/data/lutragate.db`) inside the `lutragate-data` volume. Back it up by copying that file or calling `GET /admin/export`. **Note**: `ENCRYPTION_KEY` cannot be changed once keys are stored.

### Option 2: Run with Bun or Compile a Single Binary (No Docker)

**Run directly**:

```bash
pnpm install
pnpm build   # builds shared / core / admin-ui (served same-origin by server)

ADMIN_TOKEN=dev-admin-token \
ENCRYPTION_KEY="$(openssl rand -base64 32)" \
DB_PATH=./lutragate.db \
LOG_RETENTION_DAYS=0 \
pnpm --filter @lutragate/server start
```

**Compile a standalone executable (great for Raspberry Pi / lightweight VPS / local daemon)**:

All SQL migrations are statically embedded into the binary (~60 MB, ~36 MB idle RSS, supports graceful `SIGTERM`/`SIGINT` shutdown, zero external files required):

```bash
pnpm build
bun build --compile --minify packages/server/src/index.ts --outfile lutragate-server

# Run from any directory (pass an explicit absolute DB_PATH)
ADMIN_TOKEN=bootstrap-secret \
ENCRYPTION_KEY="$(openssl rand -base64 32)" \
DB_PATH=/var/lib/lutragate/lutragate.db \
LOG_RETENTION_DAYS=90 \
./lutragate-server
```

> When signing the compiled binary with macOS Hardened Runtime for notarization, include `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory` entitlements.

### Option 3: Cloudflare Workers (Serverless)

Requires: a Cloudflare account, [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (`npm i -g wrangler`), and a custom domain on the same Cloudflare account.

```bash
cd packages/worker

# 1. Create a D1 database and put the database_id into wrangler.jsonc
wrangler d1 create lutragate

# 2. Apply migrations (migrations_dir points to ../core/migrations)
wrangler d1 migrations apply lutragate --remote

# 3. Set secrets
wrangler secret put ADMIN_TOKEN        # bootstrap only; delete after creating the first admin
wrangler secret put ENCRYPTION_KEY     # openssl rand -base64 32
```

Bind a custom domain in `wrangler.jsonc` (avoid relying on `*.workers.dev`):

```jsonc
"routes": [{ "pattern": "gw.example.com", "custom_domain": true }]
```

Deploy (builds `admin-ui` static assets automatically before `wrangler deploy`):

```bash
pnpm --filter @lutragate/worker deploy
```

**Cloudflare Access (recommended for `/admin*`)**: create a Zero Trust Access self-hosted application + Service Token and set `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` secrets (Access takes precedence over `X-Admin-Token`).

---

### Bootstrap Semantics (`ADMIN_TOKEN` Lifecycle)

`ADMIN_TOKEN` is **bootstrap-only**: it authenticates only while zero enabled administrators exist. As soon as the first administrator is created, `ADMIN_TOKEN` stops working automatically; all subsequent admin logins use `lgm_` tokens.

### Calling the Gateway

Data-plane `/v1/*` routes authenticate with `lgk_` access keys (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, or `?key=`):

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer <lgk_ access key>" -H "content-type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}'
```

Add `"stream": true` for SSE streaming. Point Claude Code, Codex, Cursor, or any OpenAI/Anthropic/Gemini-compatible client at your gateway URL.

## Built-in Web Admin UI

Served same-origin at the gateway root in both Server and Worker deployments, with English/Chinese UI and light/dark/system themes:

- **Administrator perspective**:
  - **Overview & Usage Analysis**: queries server logs directly for request volume, success rate, prompt/completion token trends, per-scene & per-provider shares, and latency percentiles (P50/P95/P99) with remembered time ranges.
  - **Raw Logs**: filter by time window, model, provider, user, scene key, status code, or failed-only; expand failed rows to inspect upstream error summaries; export RFC 4180 CSV.
  - **Providers / Keys / Mappings**: full CRUD, weights & per-provider cooldown overrides, upstream model discovery, direct connectivity tests (see [PROVIDERS.md](PROVIDERS.md)), upstream plan window quotas, live cooldown badges & one-click reset.
  - **Users & Grants**: user lifecycle, grouped grant & daily budget editor, `lgm_` reset, and `lgk_` issuance.
- **Personal perspective (`user` role or admin personal view)**: My Overview, My Usage Analysis, My Raw Logs, My Keys (self-service `lgk_` with limits/concurrency/expiry/IP allowlist), and Available Models.
- **Standalone Multi-Env Web**: build with `VITE_LUTRAGATE_STANDALONE_WEB=true` to manage and switch between multiple named gateways from one Web deployment.

**Frontend dev mode**:

```bash
pnpm install && pnpm build
pnpm --filter @lutragate/admin-ui dev
# Open http://localhost:5173
```

## Local Menu Bar / Companion Integration

The open-source repository stays a clean **Server + Worker + Built-in Web UI** stack (zero desktop shell coupling), while exposing stable headless HTTP/SSE contracts for native macOS SwiftUI `MenuBarExtra` apps, Raycast, xbar/SwiftBar, or custom status-bar monitors:

1. **Capability discovery**: `GET /version` — inspect `runtime` (`server` / `worker`) and `capabilities.sse`.
2. **Identity check**: `GET /admin/me` (`x-admin-token: <lgm_>`) — verify token and role.
3. **Today's usage & quota monitor**: `GET /admin/usage?today=1&group_by=key` — server-defined gateway midnight `window_start` + per-key requests, errors, and tokens (recommended 60s poll).
4. **Live cooldown alerts**: when `capabilities.sse === true` and role is `administrator`, subscribe to `GET /admin/events` (`Accept: text/event-stream`) for instant `event: key.cooldown` notifications (provider, key hint, failure count, upstream error).
5. **Open full console**: launch the gateway root URL in the user's default browser directly — no embedded browser shell required.

## Development & Packages

```bash
pnpm install
pnpm build       # build all workspace packages (required on a fresh clone)
pnpm test        # run all unit & integration tests
pnpm typecheck   # full TypeScript check
```

| Package | Description | License |
| :--- | :--- | :--- |
| `packages/shared` | Zod schemas, error codes, provider presets, version | MIT |
| `packages/core` | Pure routing/retry/cooldown/quota/crypto logic, shared gateway & admin handlers, unified SQL migrations (`migrations/`) | MIT |
| `packages/server` | Bun + Hono + SQLite(WAL) adapter, SSE cooldown push, Docker & single-binary entrypoint | AGPL-3.0 |
| `packages/worker` | Cloudflare Workers + D1 serverless adapter | AGPL-3.0 |
| `packages/admin-ui` | Vite + React admin UI (built-in same-origin / standalone multi-env Web) | AGPL-3.0 |

See root `LICENSE`, `packages/shared/LICENSE`, and `packages/core/LICENSE`.

## API Overview

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| POST | `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1beta/models/*:generateContent` | `Bearer <lgk_>` / `x-api-key` / `x-goog-api-key` | 4-protocol native passthrough proxy (streaming / non-streaming) |
| GET | `/v1/models` | same | Available models converged by user grants |
| GET | `/health` | none | Health check (version & uptime) |
| GET | `/version` | none | Release version + `runtime` + `capabilities` |
| GET/POST/PUT/DELETE | `/admin/providers\|keys\|mappings` | `X-Admin-Token: <lgm_>` (or Access) | Provider, key (incl. `reset_cooldown`), and mapping CRUD |
| GET | `/admin/keys/:id/usage` | same (user needs grant) | Upstream plan window quota (5-min cache) |
| GET | `/admin/events` | same (administrator, Server only) | Real-time key cooldown SSE stream (25s heartbeat) |
| GET/POST/PUT/DELETE | `/admin/users`, `POST /admin/users/:id/token\|access-keys` | same (administrator) | User CRUD, `lgm_` reset, create `lgk_` on behalf |
| GET/POST/PUT/DELETE | `/admin/access-keys` | same (user: own only) | Self-service `lgk_` (quotas / concurrency / expiry / IP allowlist) |
| GET/PUT | `/admin/users/:id/grants` | same (administrator) | Upstream key grants & grant-level daily budgets (whole-set replace) |
| GET | `/admin/me`, `/admin/me/grants` | same | Identity, own grants, and reachable models |
| GET | `/admin/usage?from=&to=&today=1&user_id=&access_key_id=&group_by=key\|model` | same (user: own only) | Server-side SQL usage aggregation (`today=1` returns `window_start`) |
| GET | `/admin/logs?from=&to=&model=&provider=&cursor=&limit=` | same (user: own only) | Cursor-paginated raw logs (max 500/page) |
| GET | `/admin/audit`, `/admin/export` | same (administrator) | Admin audit log and redacted/encrypted backup export |

Errors are uniformly `{"error":{"code":"...","message":"..."}}`; upstream 4xx responses are passed through unchanged without retry.

## Appendix: Admin API curl Cheat Sheet

```bash
# 0. Bootstrap: create the first administrator (plaintext lgm_ is shown only once)
curl -X POST http://localhost:8787/admin/users \
  -H "x-admin-token: <ADMIN_TOKEN>" -H "content-type: application/json" \
  -d '{"name":"root","role":"administrator"}'

# 1. Add a provider
curl -X POST http://localhost:8787/admin/providers \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"name":"deepseek","type":"deepseek","endpoints":{"openai":"https://api.deepseek.com"}}'

# 2. Add a key (encrypted at rest with AES-GCM)
curl -X POST http://localhost:8787/admin/keys \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"provider_id":"<PROVIDER_ID>","api_key":"sk-..."}'

# 3. Map client model → upstream model
curl -X POST http://localhost:8787/admin/mappings \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"client_model":"gpt-4o","provider_id":"<PROVIDER_ID>","upstream_model":"deepseek-chat"}'

# 4. Create a user (role "user")
curl -X POST http://localhost:8787/admin/users \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"name":"alice","role":"user"}'

# 5. Grant upstream provider keys (whole-set replace, optional daily budgets)
curl -X PUT http://localhost:8787/admin/users/<USER_ID>/grants \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"provider_key_ids":["<PROVIDER_KEY_ID>"]}'

# 6. Create an access key (plaintext lgk_ is shown only once)
curl -X POST http://localhost:8787/admin/users/<USER_ID>/access-keys \
  -H "x-admin-token: <lgm_ management token>" -H "content-type: application/json" \
  -d '{"name":"coding-agent"}'
```
