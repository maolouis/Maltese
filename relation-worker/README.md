# relation-worker（T-31 M3 / T-70 2.1.2）

关系插件与桌面/移动端同步的独立服务端：在 T-31 关系插件 15 条冻结端点（`/health`）与 T-56 账号 v2 之上，新增 T-70 **待办双向同步（`/v1/sync/*`）** 与 **路线 A 纯内存聊天中继（`/v1/chat-relay/*`）**。支持 Cloudflare Worker 与 Node 单进程两种运行方式；交付以腾讯云 Linux 单机为主。

## Node 单进程服务端（腾讯云 Linux，推荐）

`server/` 是 Node 适配层：用内置 `node:sqlite`（`DatabaseSync`）+ `node:http` 跑同一套 `src/` 业务代码，
**零运行时 npm 依赖**，要求 Node ≥ 22.18（推荐 24 LTS，需支持 type-stripping）。

```bash
# 开发机，单命令启动（代码默认 127.0.0.1:8787，DB=./data/relation.sqlite；未配 TLS 时强制回环监听）
node server/main.ts

# 全量测试（自动选用支持 type-stripping 的 Node）
node scripts/run-tests.mjs
```

```bash
# Ubuntu 22.04/24.04 部署（systemd + 备份 cron + 停机前 env 预检 + doctor）
cd relation-worker
sudo bash deploy/setup-ubuntu.sh install
sudo bash deploy/setup-ubuntu.sh doctor
```

- 部署/离线建号/备份/三级回滚（含 `user_version=5` 单向门保护）：`docs/t31-tencent-server-runbook.md`
- 同步与聊天精确协议：`docs/android-todo-sync-protocol.md`
- 桌面同步实现：`docs/desktop-todo-sync.md`；路线 A 聊天桥：`docs/chat-relay-route-a.md`
- 环境变量模板：`deploy/maltese-relation.env.example`（默认 `HOST=127.0.0.1`、`ACCOUNT_V2_ENABLED=1`、`ACCOUNT_V2_REGISTER_ENABLED=0`、`SYNC_ENABLED=1`、`CHAT_RELAY_ENABLED=1`）
- 离线预置账号（公网注册默认关闭时）：`node server/tools/provision-account.mjs --name "<名字>" --max-accounts 20`
- systemd 单元：`deploy/maltese-relation.service`
- 最小运行包：`bash deploy/make-bundle.sh` → `dist/maltese-relation-*.tar.gz`（含 `server/tools/`）
- 目标机缺 Node 时自动用 NodeSource 装 24；后端回环监听时不在 ufw 主动对公网放行 8787（公网入站由 Nginx/Caddy 反代与腾讯云安全组源 IP 白名单管控）；备份不依赖 `sqlite3` CLI（默认校验 26 表、`user_version>=5`、`integrity_check`、外键与关键表）。

### 并发与就绪探针加固（2.0.9 P1-1 / P1-6）

- `SqliteD1.batch()` 的 `BEGIN IMMEDIATE → COMMIT` 之间**零 `await`**：改为同步循环 `runSync()`，Node 单线程下不会被并发注册、`/readyz` 探针或第二条 batch 插进事务中间（不再出现 `cannot start a transaction within a transaction` 与互相回滚导致的半提交）。对外仍是 `async batch()`，`D1DatabaseLike` 契约不变。
- `readyProbe()` 成功结果缓存 `READY_PROBE_TTL_MS`（3 秒），失败结果不缓存：连续 `/readyz` 不会每次都抢 SQLite 写锁，故障也能立刻暴露。
- `/readyz`：本机回环来源（`127.0.0.0/8`、`::1`，且 socket 与解析后 IP 同时回环）轻量放行并返回完整探针；非回环来源纳入 `IpGate` 限流（超限 429 + `Retry-After`），响应只保留 `{ ok, db }`，不暴露 `environment` / `user_version` / `uptime_seconds`。

## 已实现（T-56 / 契约 2.1.0）

| 端点 | 状态 |
| --- | --- |
| `GET /health` | ✅ 契约/配额/传输策略/端点清单（`stage: M3`，`auth.pairing_enabled`） |
| `POST /v2/auth/register` | ⚠️ 默认关闭：仅 `ACCOUNT_V2_REGISTER_ENABLED=1` 开放，否则 403 `registration_disabled` |
| `POST /v2/auth/login` | ✅ 账号 + 设备 + 密码登录 |
| `POST /v2/auth/recover` | ✅ 恢复码找回，轮换凭据并撤销账号旧设备 |
| `POST /v2/auth/attach` | ✅ 旧账号设置密码并领取恢复码（已有凭证需 `current_password`） |
| `POST /v1/auth/register` | ⚠️ 仅引导首账号（`BOOTSTRAP_INVITE_CODE`），其余情况 426 |
| `POST /v1/auth/refresh` | ✅ 用 `refresh_token` 轮换新的 `device_token` |
| `POST /v1/pairing/code` | ✅ 10 位一次性配对码，10 分钟过期，服务端只存 HMAC |
| `DELETE /v1/pairing/code` | ✅ 作废当前配对码 |
| `POST /v1/pairing/claims` | ✅ 用对方配对码登记意向（`waiting_reciprocal`），请求体哈希幂等 |
| `GET /v1/pairing/candidates` | ✅ 候选列表（含双向 requested/confirmed 状态） |
| `POST /v1/pairing/candidates/:id/{confirm,cancel,reject}` | ✅ 双方都确认才在同一事务里建关系 |
| `GET /v1/relations` | ✅ 本人关系列表；peer 只含 `account_id/display_name/character_id` |
| `DELETE /v1/relations/:id` | ✅ 解绑（revoke，保留审计行）；重复/跨关系 403 |
| `POST /v1/blocks/:id` | ✅ 拉黑：同事务撤销关系、终止待配对与 RTC 投递 |
| `POST /v1/reports` | ✅ 举报（预设类别 + 服务端证据，不收聊天内容） |
| `GET /v1/admin/reports`、`POST /v1/admin/reports/:id` | ✅ 运维审核（`REPORT_ADMIN_TOKEN`，桌面端不经过） |
| `DELETE /v1/devices/:id` | ✅ 撤销自己账号的设备 |
| `PUT /v1/presence`、`GET /v1/presence/:relation_id` | ✅ M2 落库 |
| `POST /v1/rtc/sessions`、`.../signals`、`.../close` | ✅ M2 信令 |
| `GET/PUT/DELETE /v1/reminders` | ✅ M3 只存配置 |
| `POST /v1/relations/invite`、`/accept` | ⛔ 426 upgrade_required（T-56 关闭） |

## 注册口径（T-56）

- **首个账号**：`BOOTSTRAP_INVITE_CODE`（8 位数字）只在库中账号数为 0 时可用于 `/v1/auth/register`；之后该入口返回 426。
- **日常账号**：公网 `/v2/auth/register` 默认关闭（`ACCOUNT_V2_REGISTER_ENABLED=0` → 403 `registration_disabled`），内测推荐用 `node server/tools/provision-account.mjs --name "<名字>"` 离线预置后走 `POST /v2/auth/login`；仅当管理员显式设 `ACCOUNT_V2_REGISTER_ENABLED=1` 时 `/v2/auth/register` 才开放（不需要邀请码，账号与设备一起建立）。
- **上限**：`MAX_ACCOUNTS`（默认 20，0 = 不限）用 `INSERT ... SELECT ... WHERE COUNT < ?` 原子预留槽位，超限 409 `registration_unavailable`。
- **配对码**：10 位、字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（只排除 I/O/0/1，含 L/U/V）、10 分钟过期、一次性；服务端只存 HMAC（`PAIRING_HMAC_SECRET` ≥ 32 字节）。
- **猜码限流**：每账号 10 次 / 10 分钟、每 IP 30 次 / 10 分钟，持久在 `rate_limits`，`429` + `Retry-After`；`DISABLE_RATE_LIMIT=1` 仅测试用。
- **令牌**：`device_token` / `refresh_token` 均为 256-bit 随机值，只存 SHA-256；明文只在注册/登录/刷新响应里出现一次。
- **密码与恢复码**：密码 PBKDF2-SHA256（210000 次，独立盐）；恢复码 64 位十六进制，服务端只存 SHA-256，找回成功后轮换。
- **CORS**：所有 `/v1`、`/v2` 响应带 `Access-Control-Allow-Origin: *`，并支持 `OPTIONS` 预检（桌面 WebView 与 Workers 不同源）。
- **不存正文**：库里没有群聊表，`GET /v1/relations` 的 peer 不含设备信息或状态正文。

## 命令

```powershell
npm install                      # 只装 devDeps（typescript / @types/node / wrangler）
npm run typecheck                # tsc --noEmit
npm test                         # 全量 node:test（含 15 端点 parity / HTTP 集成）
npm run spike                    # Edge + Chrome 无头实测（M0 产物，见 spike/README.md）
npm run d1:migrate:local         # 本地 D1 migration（需先 npm install；本机 workerd 受限）
npm run dev                      # wrangler dev --local
```

测试运行器 `scripts/run-tests.mjs` 会在当前 node 不支持 type-stripping 时自动改用
`MALTESE_NODE` 或 `E:\node.js\node.exe`，不会静默跳过用例。

### 本机 D1 适配层

本机 `workerd` 无法启动（根因见 `docs/t31-m0-spike.md` §10.2），因此 M1 的集成测试使用
`tests/support/sqlite-d1.ts`：用 Node 内置 `node:sqlite` 在**同源 SQLite 引擎**上实现
`D1DatabaseLike`（prepared statement / batch 事务 / exec），真实跑 CRUD、UNIQUE/CHECK/外键约束。
生产 Worker 代码只依赖 `src/db.ts` 的接口，部署时原样替换为 Cloudflare `D1Database`。
远端 `migrations/0001_init.sql` 与 `wrangler.toml` 保留不变；`wrangler login` 完成前不执行远端写入。

## T-70 同步与聊天入口（2.1.2）

| 端点 | 说明 |
| --- | --- |
| `GET /v1/sync/pull`（≡ `/v1/sync/todos`） | 游标增量拉取（含墓碑），`limit` 默认 50 / 1..200，支持 `reset_required` 与无空洞 `tombstone_floor_seq` GC |
| `POST /v1/sync/push`（≡ `/v1/sync/todos/push`） | LWW 推送，`op_id` 幂等，结果仅 `applied`/`stale` |
| `GET /v1/sync/snapshot` | 增量待办页 + 最新移动清单一次拉取 |
| `GET/PUT /v1/sync/mobile-manifest`（≡ `/v1/sync/manifest`） | 白名单移动清单（当前仅 `todo`），PUT 非白名单合法 id 静默过滤并返回完整平铺清单 |
| `DELETE /v1/sync/data` | 清除本账号同步数据（无 body，可选 query `confirm=DELETE_CLOUD_SYNC_DATA`） |
| `POST /v1/chat-relay/messages`、`GET/DELETE /v1/chat-relay/messages/:id`、`POST .../ack` | 路线 A 发消息 / 原发送设备查询 / 删除确认（**纯内存，非原发送设备查 ID 一律 404**） |
| `POST /v1/chat-relay/poll`、`POST /v1/chat-relay/replies` | PC 桥拉取待回复与提交回复（回复产生即清零内存中的用户原文） |

## 约束

- **不自动部署**：仓库改动不执行 `wrangler deploy`、不在本地构建时触碰生产 `119.91.31.134`；腾讯云上线须老板确认维护窗口后按 runbook 执行。`wrangler.toml` 里的 `database_id` 是占位值。
- **表与列红线（26 表，`user_version=5`）**：schema 迁移 `0001`（8 表）→ `0002`–`0004`（累计 23 表）→ `0005_sync.sql` 新增 `sync_items`、`sync_ops`、`sync_state` 共 **26 张表**（`tests/schema.test.ts` 强制核对）。`sync_items.summary` 专存用户开启同步后的待办标题（墓碑强制 `''`）；仍严格禁止群聊表、聊天正文/消息持久表、剪贴板、通知、路径、`body`/`content`/`message`/`html`/`markdown` 等敏感列（`FORBIDDEN_TABLES`/`FORBIDDEN_COLUMNS` 不放宽）。路线 A 聊天正文只在内存存活 ≤60s，除限流哈希计数桶外零落库，日志零正文/token。
- **无群聊**：群聊端点不在契约内；`/v1/chat-relay/*` 是账号本人自有设备之间（手机 ↔ 本人 PC 桥）的点对点本机模型问答中转，不是群聊，也不计入 15 条冻结端点。
- **提醒**：`reminder_configs` 只存配置，服务端不建 cron、不发推送。
- 缓存/临时文件走 `F:\temp\maltese-t31-m1-cache` 与 `F:\temp\maltese-t31-m1-target`。

## 部署前置（login 完成前不执行）

1. `wrangler login` 或提供 `CLOUDFLARE_API_TOKEN`（M1 不登录、不索要 token）。
2. `wrangler d1 create maltese-relation`，把返回的 `database_id` 填进 `wrangler.toml`。
3. `wrangler secret put BOOTSTRAP_INVITE_CODE`（首个账号的引导码）。
4. `wrangler d1 migrations apply maltese-relation --remote`。
5. `wrangler deploy`。
# T-57 soccer (development)

The worker exposes `POST /v1/soccer/matches`, `GET /v1/soccer/matches/active?relation_id=...`, `GET /v1/soccer/matches/:id`, and `POST /v1/soccer/matches/:id/{accept,reject,cancel,act,resign}`. All require an authenticated member of an active, unblocked relation. Creation accepts `relation_id` and a UUID `client_action_id` and creates a 30-second invitation, not a match. Only the recipient may accept or reject; only the inviter may cancel. These operations accept `client_action_id` and invitation `version`; rejection, cancellation and expiration do not score or forfeit. Acceptance atomically creates the match and starts its clock. Actions accept `client_action_id`, `turn`, `version`, `kind` (`pass`, `shot`, or `save`), and `direction` for shots and saves. Directions are `left`, `center`, or `right`; scores and results are computed only by the server. Migration `0004_soccer_invitations.sql` is required before enabling the updated worker.

Poll every two seconds. Current opponent choices remain hidden until the round settles. A round lasts 30 seconds; a missing shot cannot score, and a shot without a save scores. After six seconds without a participant's heartbeat, the round clock pauses while they reconnect; more than 30 seconds of absence forfeits the match, or yields a draw if both are absent. Timeouts are processed lazily by subsequent requests. Blocking or revoking a relation aborts its active match in the same transaction. There is no leaderboard.

Soccer has independent persistent per-account 60-second buckets: 60 queries, 30 invitation commands, 60 match actions and 120 requests using an already recorded idempotency key. A replay still has to pass the handler's body/hash validation. Exceeding a bucket returns 429 with Retry-After; clients must back off and keep the same command key. Devices on the same account share these limits; presence uses a separate bucket.
