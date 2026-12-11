# LutraGate

[English](README.en.md) | 简体中文

自托管、OpenAI 兼容的多供应商 LLM 网关：把 OpenAI / Anthropic / Gemini / DeepSeek / 智谱 / 火山方舟 / Kimi / Groq 等官方 API Key 聚合到一个稳定入口，支持四协议直通、权重路由、故障自动切换与冷却、多用户授权、三级日预算配额与并发熔断，并内置同源 Web 管理端（起容器即有）。专为个人与家庭自用设计。

```
客户端 / Agent ──/v1/* (四协议直通)──▶ LutraGate 网关 ──▶ 上游供应商（多 Key 加权路由、重试与冷却）
内置管理端（同源 Web）──/admin/* + SSE──▶ 总览仪表盘 / 用量分析 / 原始日志 / 配置与授权 CRUD
本地状态栏 / 伴侣客户端 ──/admin/usage?today=1 + /admin/events──▶ 轻量常驻监视（无头 API 契约）
```

## 核心功能

- **四协议原生直通**：OpenAI Chat Completions（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`）、Anthropic Messages（`/v1/messages`）与 Gemini 原生（`/v1beta/models/*:generateContent`），支持流式 SSE 逐 chunk 透传与缓存命中 token 统计（`cached_tokens`）。
- **路由容错与实时冷却**：渠道加权随机；上游 5xx / 429 / 超时 / 网络错误自动换渠道重试；连续失败达阈值进入冷却并惰性恢复（支持按供应商覆盖阈值与冷却时长）；Server 形态支持重启回填未过期冷却，并通过 **SSE `/admin/events`** 实时推送冷却事件与失败原因。
- **多用户与两平面互斥**：`lgm_` 管理 token / `lgk_` 访问 key 两级凭证严格互斥、SHA-256 哈希存储、明文仅一次性展示；管理员按用户授权上游 key，`/v1/models` 与路由同步收敛。
- **配额、并发熔断与访问控制**：
  - **三级可选日预算**（场景级 `access_key` / 授权级 `user_key_grant` / 资产级 `provider_key`，tokens + 请求数），以网关所在机器自然日午夜翻窗，超限返回 `429 RATE_LIMITED_LOCAL` 且不写拒绝日志；
  - **场景级并发熔断**（`max_concurrency`），防止失控 Agent 触发上游风控；
  - **生命周期与网络限制**：`lgk_` 支持过期时间与双栈 CIDR IP 白名单；`lgm_` 支持过期时间与最近使用时间追踪。
- **上游套餐窗口配额**：支持为 Coding Plan 类套餐查询上游滚动窗口额度（`/admin/keys/:id/usage`，如智谱 / 火山方舟管控面凭证）。
- **服务端单一真相源可观测**：每次代理请求记录完整元数据（模型、供应商、归属、输入/缓存/输出 tokens、延迟、状态、失败摘要），管理端直接查询服务端 SQLite / D1（零客户端本地镜像同步开销），支持总览、深度用量分析、原始日志筛选与 CSV 导出。
- **安全设计**：上游 Key 使用 WebCrypto AES-GCM 加密落库，仅在转发瞬间解密；管理 API 使用显式 `X-Admin-Token` 头（无 Cookie、无 CSRF 面），支持同源/本地 CORS 守卫、IP 白名单与 Cloudflare Access。

## 服务端部署

LutraGate 提供 **Server（一等公民，完整有状态特性）** 与 **Cloudflare Workers（无服务器零租金边缘入口）** 两种形态，共用同一套 `packages/core` 路由逻辑与 `packages/core/migrations` SQL 迁移源。

### 形态能力对照（可通过 `GET /version` 查询）

| 能力 | Server (`Bun + SQLite WAL`) | Worker (`Cloudflare Workers + D1`) |
| :--- | :--- | :--- |
| 四协议转发 / 授权 / 冷却 / 配额 | 完整（单进程精确 + 重启冷却回填） | 完整（per-isolate 单例近似） |
| 日配额时区 (`capabilities.local_tz`) | 网关本机时区 (`true`) | 固定 UTC (`false`) |
| 实时冷却推送 (`capabilities.sse`) | 支持 `/admin/events` SSE (`true`) | 不支持 (`false`，前端自动跳过) |
| 日志保留期 | `LOG_RETENTION_DAYS` 可配（默认 14，`0` = 永久） | 默认 14 天（节流清理） |
| 适用场景 | VPS / 家用服务器 / NAS / 本机常驻 | 无服务器用户零租金快速上手 |

---

### 方式一：Docker Compose（推荐，最简单）

需要：Docker。启动后全程浏览器操作。

```bash
cp .env.example .env
# 编辑 .env：ADMIN_TOKEN 自定（仅用于引导创建第一个管理员），ENCRYPTION_KEY 用 openssl rand -base64 32 生成
# 可选：LOG_RETENTION_DAYS=90（设 0 表示永久保留请求日志）
docker compose up -d --build
```

打开 <http://localhost:8787>：

1. 登录页点「**首次初始化**」，粘贴 `.env` 里的 `ADMIN_TOKEN`，创建第一个管理员；
2. `lgm_` 管理 token **只显示这一次**——立即复制保存（此后全部用它登录）；
3. 进入管理界面配置供应商 / Key / 模型映射，并在用户与授权中为成员建号、授权与签发 `lgk_` 访问 key。

```bash
curl http://localhost:8787/health    # 健康检查
curl http://localhost:8787/version   # 版本与运行时能力声明
```

数据落在 `lutragate-data` 卷的单个 SQLite WAL 文件（`/data/lutragate.db`），备份即拷贝该文件或调 `GET /admin/export`。**注意**：`ENCRYPTION_KEY` 投入使用后不可更换。

### 方式二：Bun 直跑 / 编译单二进制（无 Docker）

**开发或直接运行**：

```bash
pnpm install
pnpm build   # 构建 shared / core / admin-ui（server 同源端出管理端）

ADMIN_TOKEN=dev-admin-token \
ENCRYPTION_KEY="$(openssl rand -base64 32)" \
DB_PATH=./lutragate.db \
LOG_RETENTION_DAYS=0 \
pnpm --filter @lutragate/server start
```

**编译为独立单二进制（适合树莓派 / 轻量 VPS / 本机常驻守护）**：

SQL 迁移已静态内嵌进产物，脱离仓库目录即可零依赖运行（约 60 MB，常驻内存 ~36 MB，支持 `SIGTERM`/`SIGINT` 优雅退出）：

```bash
pnpm build
bun build --compile --minify packages/server/src/index.ts --outfile lutragate-server

# 任意目录启动（建议显式传入绝对 DB_PATH）
ADMIN_TOKEN=bootstrap-secret \
ENCRYPTION_KEY="$(openssl rand -base64 32)" \
DB_PATH=/var/lib/lutragate/lutragate.db \
LOG_RETENTION_DAYS=90 \
./lutragate-server
```

> 若在 macOS 上对编译后的单二进制启用 Hardened Runtime 签名公证，签名时须附带 `com.apple.security.cs.allow-jit` 与 `com.apple.security.cs.allow-unsigned-executable-memory` entitlements。

### 方式三：Cloudflare Workers（无服务器部署）

需要：Cloudflare 账号、[Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)（`npm i -g wrangler`）、一个托管在同账号的自有域名。

```bash
cd packages/worker

# 1. 创建 D1 数据库，将输出的 database_id 填入 wrangler.jsonc
wrangler d1 create lutragate

# 2. 执行远程迁移（migrations_dir 已统一指向 ../core/migrations）
wrangler d1 migrations apply lutragate --remote

# 3. 配置 Secret
wrangler secret put ADMIN_TOKEN        # 仅引导用，建好管理员后可删除
wrangler secret put ENCRYPTION_KEY     # openssl rand -base64 32
```

在 `wrangler.jsonc` 顶部绑定自定义域名（大陆环境不建议依赖 `*.workers.dev`）：

```jsonc
"routes": [{ "pattern": "gw.example.com", "custom_domain": true }]
```

然后部署（`deploy` 脚本会自动先构建 `admin-ui` 静态资源再 `wrangler deploy`）：

```bash
pnpm --filter @lutragate/worker deploy
```

**推荐开启 Cloudflare Access**（保护 `/admin*`）：在 Zero Trust → Access 创建自托管应用并生成 Service Token，配置 `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET` Secret（配置后 Access 优先于 `X-Admin-Token`）。

---

### 引导语义（`ADMIN_TOKEN` 生命周期）

`ADMIN_TOKEN` **仅用于引导**：当系统中尚无任何启用的 administrator 时，可用它创建第一个管理员；创建成功后自动失效，不再构成长期后门。此后管理面一律使用 `lgm_`。

### 调用网关（客户端接入）

数据面 `/v1/*` 使用 `lgk_` 访问 key（支持 `Authorization: Bearer`、`x-api-key`、`x-goog-api-key`、`?key=`）：

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer <lgk_访问key>" -H "content-type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}'
```

流式加 `"stream": true` 即可。Claude Code / Codex / Cursor 等工具直接将 Base URL 指向网关地址即可接入。

## Web 管理端

**内置同源形态（默认）**：Server 与 Worker 均在根路径直接端出内置 Web UI，同源预填地址，支持中/英双语与浅色/深色/跟随系统主题：

- **管理员视角**：
  - **总览与用量分析**：直接查询服务端实时日志，展示请求量、成功率、输入/输出 Token 趋势、场景与供应商流量占比、延迟分位数（P50/P95/P99），支持自定义时间窗与跨会话记忆。
  - **原始日志**：按时间窗、模型、供应商、用户、场景 Key、状态码与「仅失败」多维筛选，失败行可展开查看上游错误摘要，支持一键导出 RFC 4180 CSV。
  - **供应商 / Key / 映射**：CRUD、权重与冷却覆盖策略、上游模型发现、连通性直连测试（见 [PROVIDERS.md](PROVIDERS.md)）、套餐窗口配额查看、实时冷却徽章与一键恢复。
  - **用户与授权**：多用户管理、按供应商分组的授权与日预算配额编辑器、`lgm_` 重置与 `lgk_` 代建。
- **个人视角（`user` 角色或管理员切个人视角）**：我的总览、我的用量分析、我的原始日志、我的 Key（自建/设限额与并发/吊销 `lgk_`）、可用模型（按授权收敛）。
- **独立多环境 Web 部署**：构建时传入 `VITE_LUTRAGATE_STANDALONE_WEB=true`，可一份 Web 端管理多个具名网关环境并一键切换。

**前端开发模式**：

```bash
pnpm install && pnpm build
pnpm --filter @lutragate/admin-ui dev
# 访问 http://localhost:5173
```

## 本地状态栏 / 伴侣客户端接入

LutraGate 开源仓本身保持纯粹的 **Server + Worker + 内置 Web UI**（不包含桌面壳或闭源依赖），但所有用于状态栏监视的能力均通过稳定的无头 HTTP/SSE 契约对外开放，可轻松对接 macOS 原生 SwiftUI `MenuBarExtra`、Raycast、xbar/SwiftBar 或自建状态栏脚本：

1. **能力探测**：`GET /version` — 读取 `runtime`（`server` / `worker`）与 `capabilities.sse`。
2. **身份确认**：`GET /admin/me`（携带 `x-admin-token: <lgm_>`）— 校验凭证与角色。
3. **今日用量与配额监视**：`GET /admin/usage?today=1&group_by=key` — 由服务端按网关自然日午夜返回 `window_start` 与各 Key 当日请求数 / 错误数 / Token 用量（推荐 60 秒轮询一次）。
4. **实时冷却告警**：当 `capabilities.sse === true` 且角色为 `administrator` 时，订阅 `GET /admin/events`（`Accept: text/event-stream`），即时接收 `event: key.cooldown` 推送（含供应商、Key 尾号、失败次数与上游错误摘要）。
5. **打开完整控制台**：菜单栏点击直接用系统默认浏览器打开网关根地址即可，无需内嵌浏览器壳。

## 开发与仓库结构

```bash
pnpm install
pnpm build       # 构建全部 workspace 包（首次克隆必需）
pnpm test        # 运行全部单元测试与集成测试
pnpm typecheck   # 全仓 TypeScript 类型检查
```

| 包 | 说明 | 许可 |
| :--- | :--- | :--- |
| `packages/shared` | Zod schema、错误码、预置供应商目录与版本号 | MIT |
| `packages/core` | 纯路由/重试/冷却/配额/加密逻辑、共享网关与管理层、统一 SQL 迁移（`migrations/`） | MIT |
| `packages/server` | Bun + Hono + SQLite(WAL) 适配器、SSE 冷却推送、Docker 与单二进制入口 | AGPL-3.0 |
| `packages/worker` | Cloudflare Workers + D1 无服务器适配器 | AGPL-3.0 |
| `packages/admin-ui` | Vite + React 管理端（内置同源端出 / 独立多环境 Web） | AGPL-3.0 |

详见根目录 `LICENSE`、`packages/shared/LICENSE` 与 `packages/core/LICENSE`。

## API 一览

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| POST | `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、`/v1beta/models/*:generateContent` | `Bearer <lgk_>` / `x-api-key` / `x-goog-api-key` | 四协议原生直通代理（流式/非流式） |
| GET | `/v1/models` | 同上 | 按用户授权收敛的可用模型列表 |
| GET | `/health` | 无 | 健康检查（版本与 uptime） |
| GET | `/version` | 无 | 发布版本 + `runtime` + `capabilities` |
| GET/POST/PUT/DELETE | `/admin/providers\|keys\|mappings` | `X-Admin-Token: <lgm_>`（或 Access） | 供应商、Key（含 `reset_cooldown`）与映射 CRUD |
| GET | `/admin/keys/:id/usage` | 同上（user 需有对应 grant） | 上游套餐窗口配额查询（带 5 分钟缓存） |
| GET | `/admin/events` | 同上（administrator，仅 Server） | 实时 Key 冷却 SSE 事件流（25s 心跳） |
| GET/POST/PUT/DELETE | `/admin/users`、`POST /admin/users/:id/token\|access-keys` | 同上（administrator） | 用户管理、`lgm_` 重置、代建 `lgk_` |
| GET/POST/PUT/DELETE | `/admin/access-keys` | 同上（user 仅自己的） | `lgk_` 自助管理（限额 / 并发 / 过期 / IP 白名单） |
| GET/PUT | `/admin/users/:id/grants` | 同上（administrator） | 上游 Key 授权与授权级日预算（整组替换） |
| GET | `/admin/me`、`/admin/me/grants` | 同上 | 当前身份、自己的授权与可达模型 |
| GET | `/admin/usage?from=&to=&today=1&user_id=&access_key_id=&group_by=key\|model` | 同上（user 仅自己的） | 服务端 SQL 用量聚合（`today=1` 返回 `window_start`） |
| GET | `/admin/logs?from=&to=&model=&provider=&cursor=&limit=` | 同上（user 仅自己的） | 游标分页原始日志（单页上限 500） |
| GET | `/admin/audit`、`/admin/export` | 同上（administrator） | 管理审计日志、配置脱敏/密文备份导出 |

错误统一返回 `{"error":{"code":"...","message":"..."}}`；上游 4xx 原样透传不重试。

## 附录：管理 API curl 速查

```bash
# 0. 引导：用 ADMIN_TOKEN 创建第一个 administrator（lgm_ 明文仅此一次）
curl -X POST http://localhost:8787/admin/users \
  -H "x-admin-token: <ADMIN_TOKEN>" -H "content-type: application/json" \
  -d '{"name":"root","role":"administrator"}'

# 1. 添加供应商
curl -X POST http://localhost:8787/admin/providers \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"name":"deepseek","type":"deepseek","endpoints":{"openai":"https://api.deepseek.com"}}'

# 2. 录入 Key（服务端 AES-GCM 加密落库）
curl -X POST http://localhost:8787/admin/keys \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"provider_id":"<PROVIDER_ID>","api_key":"sk-..."}'

# 3. 映射客户端模型 → 上游模型
curl -X POST http://localhost:8787/admin/mappings \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"client_model":"gpt-4o","provider_id":"<PROVIDER_ID>","upstream_model":"deepseek-chat"}'

# 4. 建用户（user 角色）
curl -X POST http://localhost:8787/admin/users \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"name":"alice","role":"user"}'

# 5. 授权上游 provider_key（整组替换，可附加日预算）
curl -X PUT http://localhost:8787/admin/users/<USER_ID>/grants \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"provider_key_ids":["<PROVIDER_KEY_ID>"]}'

# 6. 创建访问 key（lgk_ 明文仅此一次）
curl -X POST http://localhost:8787/admin/users/<USER_ID>/access-keys \
  -H "x-admin-token: <lgm_管理token>" -H "content-type: application/json" \
  -d '{"name":"coding-agent"}'
```
