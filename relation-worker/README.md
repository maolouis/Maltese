# relation-worker（T-31 M3）

Maltese 2.0.9 关系插件的独立服务端，**与主应用完全解耦**：不参与根 `package.json`、不碰 `src-tauri/`、不改 `src/App.tsx`。

当前阶段 = **M3**（15 条冻结端点 + `/health` 全部落地）。支持 Cloudflare Worker 与 Node 单进程两种运行方式；本次交付以腾讯云 Linux 单机为主。

## Node 单进程服务端（腾讯云 Linux，推荐）

`server/` 是 Node 适配层：用内置 `node:sqlite`（`DatabaseSync`）+ `node:http` 跑同一套 `src/` 业务代码，
**零运行时 npm 依赖**，要求 Node ≥ 22.18（推荐 24 LTS，需支持 type-stripping）。

```bash
# 开发机，单命令启动（默认 0.0.0.0:8787，DB=./data/relation.sqlite）
node server/main.ts

# 全量测试（自动选用支持 type-stripping 的 Node）
node scripts/run-tests.mjs
```

```bash
# Ubuntu 22.04/24.04 生产部署（systemd + 备份 cron + 首账号引导码）
cd relation-worker
sudo bash deploy/setup-ubuntu.sh install
```

- 部署/首账号/备份/回滚：`docs/t31-tencent-server-runbook.md`
- 环境变量模板：`deploy/maltese-relation.env.example`
- systemd 单元：`deploy/maltese-relation.service`
- 最小运行包：`bash deploy/make-bundle.sh` → `dist/maltese-relation-*.tar.gz`
- 目标机缺 Node 时自动用 NodeSource 装 24；`ufw` 已启用时自动放行 `8787/tcp`；备份不依赖 `sqlite3` CLI。

### 并发与就绪探针加固（2.0.9 P1-1 / P1-6）

- `SqliteD1.batch()` 的 `BEGIN IMMEDIATE → COMMIT` 之间**零 `await`**：改为同步循环 `runSync()`，Node 单线程下不会被并发注册、`/readyz` 探针或第二条 batch 插进事务中间（不再出现 `cannot start a transaction within a transaction` 与互相回滚导致的半提交）。对外仍是 `async batch()`，`D1DatabaseLike` 契约不变。
- `readyProbe()` 成功结果缓存 `READY_PROBE_TTL_MS`（3 秒），失败结果不缓存：连续 `/readyz` 不会每次都抢 SQLite 写锁，故障也能立刻暴露。
- `/readyz`：本机回环来源（`127.0.0.0/8`、`::1`，且 socket 与解析后 IP 同时回环）轻量放行并返回完整探针；非回环来源纳入 `IpGate` 限流（超限 429 + `Retry-After`），响应只保留 `{ ok, db }`，不暴露 `environment` / `user_version` / `uptime_seconds`。

## 已实现

| 端点 | 状态 |
| --- | --- |
| `GET /health` | ✅ M1 契约/配额/传输策略/端点清单 |
| `POST /v1/auth/register` | ✅ 邀请制注册；返回 `account_id + device_token + refresh_token` |
| `POST /v1/auth/refresh` | ✅ 用 `refresh_token` 轮换新的 `device_token` |
| `POST /v1/relations/invite` | ✅ 8 位一次性邀请码，10 分钟过期，每账号 10 分钟最多 5 次 |
| `POST /v1/relations/accept` | ✅ 接受邀请；重放 409，过期/跨关系/自己 403 |
| `GET /v1/relations` | ✅ 本人关系列表；peer 只含 `account_id/display_name/character_id` |
| `DELETE /v1/relations/:id` | ✅ 解绑（revoke，保留审计行）；重复/跨关系 403 |
| `PUT /v1/presence` | ✅ M2 落库 |
| `GET /v1/presence/:relation_id` | ✅ M2 落库 |
| `POST /v1/rtc/sessions` | ✅ M2 建会话（3 组 STUN） |
| `POST /v1/rtc/sessions/:id/signals` | ✅ M2 投递信令 |
| `GET /v1/rtc/sessions/:id/signals` | ✅ M2 拉取信令 |
| `POST /v1/rtc/sessions/:id/close` | ✅ M2 关闭会话 |
| `GET/PUT/DELETE /v1/reminders` | ✅ M3 只存配置 |

## 注册口径（M1）

- **首个账号**：`BOOTSTRAP_INVITE_CODE` 环境变量（8 位数字）。Cloudflare 用 `wrangler secret` 注入；Node 部署用 `/etc/maltese-relation.env`（600）。只在库中账号数为 0 时生效；之后自动失效。
- **后续账号**：任一已注册账号调用 `POST /v1/relations/invite` 生成 8 位码；未注册者用该码调用 `POST /v1/auth/register`，注册成功即与该邀请人建立 `active` 关系。已注册账号之间走 `POST /v1/relations/accept`。
- **20 账号硬上限**：注册用 `INSERT ... SELECT ... WHERE COUNT < 20` 原子预留账号槽位，第 21 个插入 0 行并返回 `403 account_limit_reached`；不再 count-then-insert。
- **邀请码限流**：同样用单条 `INSERT ... SELECT ... WHERE COUNT < 5` 原子占用配额，并发只放行 5 个。
- **令牌**：`device_token` / `refresh_token` 均为 256-bit 随机值，D1 **只存 SHA-256**；明文只在注册/刷新响应里出现一次。refresh 轮换 `device_token`，旧 token 立即 401。
- **恢复码**：客户端本地生成 24 字符 Crockford Base32，只把 SHA-256 哈希随注册请求上传（`recovery_code_hash`）；服务端不存明文。M1 没有恢复端点，UI 必须一次性警示。
- **邀请码**：哈希入库、10 分钟过期、一次性；重放 409、过期/自己接受/已存在关系 403。
- **CORS**：所有 `/v1` 响应带 `Access-Control-Allow-Origin: *`，并支持 `OPTIONS` 预检（桌面 WebView 与 Workers 不同源）。
- **不存正文**：D1 仍只有 8 张表，无群聊表；`GET /v1/relations` 的 peer 不含设备信息或状态正文。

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

## 约束

- **不部署**：M1 仍不执行 `wrangler deploy`，不创建 D1/Worker/账号。`wrangler.toml` 里的 `database_id` 是占位值。
- **不存正文**：D1 只有 8 张表，禁止群聊表，禁止聊天/剪贴板/通知/待办/标题/路径列（`tests/schema.test.ts` 强制）。
- **2.0.9 不含群聊**：任何 group/chat 端点都不在契约内。
- **提醒**：`reminder_configs` 只存配置，服务端不建 cron、不发推送。
- 缓存/临时文件走 `F:\temp\maltese-t31-m1-cache` 与 `F:\temp\maltese-t31-m1-target`。

## 部署前置（login 完成前不执行）

1. `wrangler login` 或提供 `CLOUDFLARE_API_TOKEN`（M1 不登录、不索要 token）。
2. `wrangler d1 create maltese-relation`，把返回的 `database_id` 填进 `wrangler.toml`。
3. `wrangler secret put BOOTSTRAP_INVITE_CODE`（首个账号的引导码）。
4. `wrangler d1 migrations apply maltese-relation --remote`。
5. `wrangler deploy`。
