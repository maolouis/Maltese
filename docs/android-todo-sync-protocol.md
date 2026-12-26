# T-70 待办双向同步与路线 A 聊天中继协议（2.1.2）

> 日期：2026-12-23 · 工作树/分支：`T-70-Server-Desktop` / `maolouis/t70-server-desktop-212`（基线 `v2.1.1`）
> 状态：**服务端 `relation-worker` 与 Windows 桌面端已实现并通过测试**（含 `0005_sync.sql`、`/v1/sync/*`、`/v1/chat-relay/*`）。
> Track 2 Android 在独立工作树（`E:\Maltese\Maltese\T-70-Android-App`）并行开发；**本次 Track 1 未改动 `android/` 目录任何文件**。
> 本文以当前源码（`src/sync.ts`、`src/sync-validation.ts`、`src/chat-relay.ts`、`src/account-v2.ts`、`src/auth.ts`）为准，取代 T-45 旧草稿中尚未实现/不一致的表述（如 `sync_todos` 表名、manifest 非白名单报 400、`limit` 越界裁剪等）。
> 关联文档：`docs/desktop-todo-sync.md`（Windows 桌面同步实现）、`docs/chat-relay-route-a.md`（路线 A 端到端聊天桥）、`docs/t31-tencent-server-runbook.md`（部署运维）。

## 1. 范围

**本协议负责**（全部位于 `relation-worker` 同进程、同账号域、独立表/独立路由/独立限流）：

- 待办（Todo）双向同步：增量拉取、组合快照拉取、推送变更（新增/编辑/完成/显式删除墓碑）、清除云端同步数据；
- 移动端插件清单（Mobile Manifest）：桌面端上传白名单清单，Android 拉取用于移动端入口展示；
- 路线 A 基础聊天（`/v1/chat-relay/*`）：手机/移动端发消息 → PC 内存桥接拉取并调用桌面本机模型回复 → 原发送设备拉取回复（**纯内存，正文不落库**）；
- 复用既有账号 v2 鉴权（`/v2/auth/login|recover`、`/v1/auth/refresh`、`DELETE /v1/devices/:id`）。

**明确不做**（延期/禁止）：

| 项 | 结论 |
| --- | --- |
| 公网免邀请密码注册 | 默认关闭：`ACCOUNT_V2_REGISTER_ENABLED` 不等于 `"1"` 时 `/v2/auth/register` 返回 `403 registration_disabled`；内测用 `server/tools/provision-account.mjs` 离线预置 |
| 桌面 `8080` 本地模型服务 | 不暴露到公网；由桌面进程在本机回环调用，服务端只做请求/回复中转 |
| 局域网直连 PC / 客户端监听端口 | 禁止；客户端不监听任何对外端口，全部出站 HTTPS/HTTP 轮询 |
| 待办跨午夜归档、每日笔记、日记、剪贴板、通知、群聊 | 不同步、不建表、不落库 |
| 插件 HTML / 命令 / 设置 / 凭据 | 不同步；清单只允许服务端白名单常量字段 `id/kind/name/route` |

### 1.1 隐私边界（允许上云 vs 禁止）

| 类别 | 仅用户开启对应功能后允许传输 | 明确禁止上传/落库/下发 |
| --- | --- | --- |
| 身份 | `account_id`、`device_id/name/platform/app_version` | PC 的 relation/DSH/模型 API key、cookie、恢复码明文、`localStorage` 会话整包、Keystore/DPAPI/keyring 内容 |
| 待办 | `id/title/completed/created_at/completed_at/started_at/active_since/elapsed_ms/updated_at_ms/deleted`（+服务端生成的 `server_seq`、`updated_by_device_id`） | 跨午夜自动归档内容（不打墓碑、不删除云端）、`daily_note`、日记、`save_directory`、Markdown 导出内容 |
| 插件 | 白名单清单的 `id/kind/name/route`、`seq` | 插件 HTML/JS/命令/args/设置/路径/凭据/截图 |
| 聊天（路线 A） | 仅在用户主动开启聊天中继时，正文在**内存**中短暂中转（用户原文 ≤60s，回复再保留 ≤60s），**绝不写入 SQLite/文件/KV/日志** | `focusd-island-pet-chat-messages` 历史聊天落库、持久会话表/聊天表、prompt 落库、模型配置与 API key 上云、日志打印正文/token |

> **路线 A 可用性与内存边界**：会话状态保存在 `relation-worker` 进程内存 Map 中；进程重启、升级或崩溃后未完成的聊天请求即丢失（客户端应把 404/超时视为未送达并提示重试），不会持久恢复。

---

## 2. 传输与通用约定

- **Base URL**：由客户端配置。内测桌面白名单仅放行精确字符串 `http://119.91.31.134:8787`（其它非回环 `http://` 一律硬拒；可用环境变量 `MALTESE_RELATION_ALLOW_BETA_CLEARTEXT=0`/`false` 关闭该内测例外）。
- **服务端监听硬约束**：`relation-worker` 自身必须 `HOST=127.0.0.1`（代码默认即为 `127.0.0.1`）。
  - 未配置 `TLS_CERT_PATH`/`TLS_KEY_PATH` 时，非回环 `HOST` 启动即抛 `ConfigError(HOST)`（`plaintext HTTP requires a loopback-only listener`）；
  - `TRUST_PROXY=1` 时 `HOST` 必须回环（否则抛 `ConfigError(TRUST_PROXY)`）；仅当直连 socket 为回环地址时桥接层才采信 `X-Forwarded-For` **第一段**（因此反代必须用 `$remote_addr` **覆盖** XFF，不能追加）。
  - 公网 `8787`（内测）或 `443`（正式 HTTPS）一律由 Nginx/Caddy 反代到本机回环端口，详见 `docs/t31-tencent-server-runbook.md`。
- **路径前缀**：`/v1/sync/*` 与 `/v1/chat-relay/*`（聊天路由不占用 `FROZEN_ENDPOINTS` 15 端点契约，不改变 `/health` 的 `stage`/`contract`）。
- **编码**：JSON UTF-8；字段名 `snake_case`；业务时间戳为 int64 毫秒（`server_time_ms` 也是毫秒；但 SQLite `accounts.created_at` 等账号审计列是**秒**）。
- **鉴权**：`Authorization: Bearer <device_token>`。除 `/v2/auth/login`、`/v2/auth/recover`、`/v1/auth/refresh` 外，同步与聊天接口全部要求有效设备令牌。
- **请求体上限**：同步 JSON body ≤ **16KB**（`MAX_BODY_BYTES` 默认 16384，只能调小不能调大），超出发送 `413 payload_too_large`。`/v1/sync/*` 单页响应预算约 **48KB**（见 §5 各接口），桌面代理响应上限 64KB。
- **统一错误信封**（`ErrorEnvelope`）：

```json
{ "error": { "code": "rate_limited", "message": "Too many requests.", "retry_after_seconds": 30, "retry_after": 30, "request_id": "..." } }
```

- **三类 400 形状的区别（客户端必须区分）**：
  1. **同步业务校验失败**：HTTP 400，`error.code = "invalid_body"`，`error.issues` 为数组 `[{ field, code, detail }]`。其中 **`issues[].code`** 取值只有 `invalid_type` / `invalid_format` / `out_of_range` / `unknown_field` / `missing_field`；`field` 只含静态字段名或数字下标（如 `ops[0].item.title`、`entries[2].id`），`detail` 为静态英文串，**绝不回显用户输入**。若 query 出现未知键或重复键，报 `unknown_field`（`DELETE /v1/sync/data` 的未知 query 键报 `issues: []`）。
  2. **JSON 解析/非对象/空体**（`readJsonBody`）：HTTP 400，`error.code = "invalid_json"`；请求体超 16KB 返回 413 `payload_too_large`。聊天路由对非对象 JSON 统一映射为 `400 invalid_body`。
  3. **聊天额外字段（未声明键）**：HTTP 400，**顶层 `error.code = "unknown_field"`**，并附带 `issues: [{ field: "body", code: "unknown_field", detail: "仅允许契约声明的字段" }]`（不回显具体非法键名）。聊天其它参数不合法（如 `text` 非字符串、含禁用控制字符、`request_id` 非 UUID、`limit` 越界）返回 **400 `invalid_body`**。
- 所有 4xx/5xx 响应与日志只含静态文案；500 统一 `internal_error` 静态 message，不透出 SQL 错误或堆栈。

## 3. 鉴权契约（账号 v2）

1. **离线预置账号（内测推荐，`ACCOUNT_V2_REGISTER_ENABLED=0` 默认开启保护）**
   - 管理员在服务器本机执行：
     `sudo node /opt/maltese-relation/server/tools/provision-account.mjs --name "<显示名1..24字>" --max-accounts 20`
   - 工具直接写 `accounts` 与 `account_credentials`（PBKDF2-HMAC-SHA256，210,000 次迭代，16 字节盐，256-bit 哈希小写 hex；`created_at`/`updated_at` 为**秒**），**不插 `devices`**。`account_id` 为小写 UUID v4；`invite_code_hash` 填随机 32 字节哈希占位（v2 密码登录不查它）。
   - 明文一次性密码（24 位 base64url 字符，144 bit 熵，满足 12..256B 密码规则）与 64hex 恢复码只在终端打印一次。
2. **登录**：`POST /v2/auth/login`
   - 请求（仅允许 3 个键）：`{ "account_id": "<uuid>", "device_name": "1..32字无控制字符", "password": "12..256B UTF-8" }`
   - 成功 200：`{ "account_id", "device_id", "device_token", "refresh_token" }`，服务端自行插入新设备行（`devices`）。
   - `ACCOUNT_V2_ENABLED != "1"` → `503 accounts_disabled`；`ACCOUNT_V2_REGISTER_ENABLED` 关闭时 `POST /v2/auth/register` → `403 registration_disabled`（**在 login 之前检查开关，login 不受注册开关影响**）。
   - 限流桶：`account:login:global` 1000/600s、`account:login:ip` 10/600s、`account:login:id:<account_id>` 10/600s（超限 429 `rate_limited` + `Retry-After`）。注意：因 IP 桶限制为每 IP 10 分钟 10 次失败尝试，反代 `TRUST_PROXY=1` + XFF `$remote_addr` 覆盖对公网安全极其关键（伪造 XFF 不能绕过限流）。
3. **刷新**：`POST /v1/auth/refresh`
   - 请求体只看 JSON body 的 `{ "refresh_token": "..." }`（不看 Authorization 头）。
   - 200 响应 `{ "device_token": "<新64hex>" }`：**会轮换 `device_token`（更新该设备行 `device_token_hash` 与 `token_issued_at`），旧 `device_token` 立即失效**；`refresh_token` 本身不变。
   - 客户端收到 401 `unauthorized`（设备令牌失效/撤销）时应进入单飞刷新：拿到新 `device_token` 后重试一次原请求；若 refresh 返回 401（`refresh_token` 无效/设备已撤销/账号非 active），必须清本地令牌并进入待登录态，不要无限刷新。
   - 刷新限流：`refresh:global` 10000/600s、`refresh:ip` 30/600s。
4. **撤销与恢复**：
   - `DELETE /v1/devices/:id`：撤销自己账号下的指定设备（校验 UUID，非本账号设备不可撤）；用于客户端登出，不连坐同账号其它设备。
   - `POST /v2/auth/recover`：请求 `{ account_id, device_name, password(新密码), recovery_code(64hex) }`；校验恢复码 SHA-256 匹配后**更新密码、轮换恢复码、吊销该账号全部既有未撤销设备**，并为当前设备签发新 `device_token`/`refresh_token`，200 返回 `{ account_id, device_id, device_token, refresh_token, recovery_code(新恢复码) }`。客户端旧 token 此后全部失效，须保存新恢复码并优雅回到已登录状态。
5. **独立设备会话**：桌面同步、Android 同步各自使用独立 `device_name` 登录获取自己的设备令牌，**禁止**互相借用桌面关系插件的 token（`maltese-relation:session`）或互相代登。桌面同步登出只 `DELETE` 自己的 `device_id`。

---

## 4. 数据模型与 SQLite Schema

### 4.1 迁移与表规模

- `server/sqlite-d1.ts` `SCHEMA_VERSION = 5`，迁移链幂等：
  - v1（`0001_init.sql`）：8 张表，`user_version=1`；
  - v2–v4（`0002_pairing.sql`、`0003_soccer.sql`、`0004_soccer_invitations.sql`）：累计 23 张表，`user_version=4`；
  - v5（`0005_sync.sql`）：新增 3 张 `sync_*` 表，总计 **26 张表**，`user_version=5`。
- 服务启动时自动执行 `SqliteD1.migrate()` 完成升级；`PRAGMA user_version > 5` 时拒绝启动（单向门保护）。
- 红线约束未放宽：不新增聊天/消息/正文持久表；`FORBIDDEN_TABLES` / `FORBIDDEN_COLUMNS`（禁止 `body`/`content`/`message`/`clipboard`/`notification`/`path`/`html`/`markdown` 等敏感列）保持生效；`sync_items` 的标题物理列名为 **`summary`**，由 `schema.test.ts` 白名单精确放行并与 `0005_sync.sql` 一一核对。
- `/readyz`：从本机回环 socket 访问返回完整探针（含 `"user_version":5`、`"db":"ok"`、`"environment"` 等）；从非回环访问只返回 `{ ok, db }`。

### 4.2 三张同步表

1. **`sync_items`**（15 列，主键 `(account_id, item_id)`）：
   `account_id, item_id, summary, completed, created_at_ms, completed_at_ms, started_at_ms, active_since_ms, elapsed_ms, updated_at_ms, server_seq, last_op_id, deleted, purge_after_ms, updated_by_device_id`
   - 索引：`(account_id, server_seq)`、以及 `purge_after_ms` 的部分索引；
   - CHECK：`length(summary) <= 500`、`deleted = 0 OR summary = ''`（墓碑强制清空标题 `summary=''`）、`purge_after_ms` 与 `deleted` 互斥（普通行 `purge_after_ms` 为 `NULL`，墓碑行非空）。
2. **`sync_ops`**（4 列，主键 `(account_id, op_id)`）：
   `account_id, op_id, item_id, created_at_ms`；另有 1 个时间索引；用于 **7 天**幂等去重，由 GC 清理。
3. **`sync_state`**（7 列，主键 `account_id`）：
   `account_id, sync_seq, tombstone_floor_seq, manifest_seq, manifest_updated_at_ms, manifest_json, last_cleanup_ms`（计数/时间列默认 0，`manifest_json` 默认 `'{"seq":0,"updated_at_ms":0,"entries":[]}'`）。

> 字段映射：wire JSON 的 `title` ↔ SQLite 的 `summary`；`id` ↔ `item_id`；`created_at/completed_at/started_at/active_since/elapsed_ms/updated_at_ms` 对应 `*_ms` 列；`completed`/`deleted` 在 SQLite 存 0/1、在 JSON 为布尔值。

### 4.3 Wire `TodoItem`（12 个 snake_case 键）

| JSON 字段 | 类型 | 约束/说明 |
| --- | --- | --- |
| `id` | string | 正则 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/`（1..96 字符）；客户端生成，主键一部分 |
| `title` | string | trim 后 1..500 码点、UTF-8 ≤4000B、禁控制字符 `[\u0000-\u001f\u007f]`；墓碑恒为 `""`（服务端强制） |
| `completed` | bool | 非删除项必填布尔 |
| `created_at` | int64 ms | 缺省取服务端 now，并 clamp 到 `<= now + 5min`；合并时取 `MIN(old, new)` |
| `completed_at` | int64 ms \| null | 完成时间，未完成/墓碑为 null |
| `started_at` | int64 ms \| null | 原样保留 |
| `active_since` | int64 ms \| null | 原样保留 |
| `elapsed_ms` | int64 | 范围 0..31,536,000,000（365 天） |
| `updated_at_ms` | int64 ms | LWW 依据；要求 ≥ `1_577_836_800_000`（2020-01-01），服务端置 `max(min(v, now + 5min), created_at_ms)`（既限制未来时钟，又保证不小于 `created_at`） |
| `deleted` | bool | 必填布尔；`true` 为删除墓碑 |
| `server_seq` | int64 | **服务端生成**：账号内单调递增序号（允许空洞，见 §6） |
| `updated_by_device_id` | string \| null | **服务端生成**：最后写入该行的设备 ID |

- **push 请求**：`item` 提交上述前 10 个客户端字段（`server_seq` 与 `updated_by_device_id` 无需客户端填，服务端生成/忽略）；非删除项 `completed` 必填布尔；`deleted` 对所有项必填布尔。
- **push / pull / snapshot 响应**：`item` 均返回完整 12 键。

### 4.4 `MobileManifest`

- 服务端内置白名单常量 `MOBILE_MANIFEST_ALLOWLIST` 当前**仅有一项**：
  `todo: { kind: "builtin", name: "待办", route: "todo" }`。
- 平铺结构（GET 响应、PUT 响应、`snapshot.mobile_manifest` 都是它，**不再嵌套 `manifest` 字段**）：

```json
{ "seq": 3, "updated_at_ms": 1766400000000, "entries": [ { "id": "todo", "kind": "builtin", "name": "待办", "route": "todo" } ] }
```

---

## 5. 同步接口（`/v1/sync/*`）

### 5.0 路由别名、开关与总开关优先级

| 功能 | 主路径 | 兼容别名（同 handler、同响应） | 方法 |
| --- | --- | --- | --- |
| 增量拉取 | `GET /v1/sync/pull` | `GET /v1/sync/todos` | GET |
| 推送变更 | `POST /v1/sync/push` | `POST /v1/sync/todos/push` | POST |
| 组合快照 | `GET /v1/sync/snapshot` | 无 | GET |
| 移动清单读 | `GET /v1/sync/mobile-manifest` | `GET /v1/sync/manifest` | GET |
| 移动清单写 | `PUT /v1/sync/mobile-manifest` | `PUT /v1/sync/manifest` | PUT |
| 清除云端数据 | `DELETE /v1/sync/data` | 无 | DELETE |

- 未知 `/v1/sync/...` 路径 → 404 `not_found`；已知路径但 HTTP 方法不符 → 405 `method_not_allowed` 并带 `Allow` 响应头。
- 检查顺序：先查 `SYNC_ENABLED === "0"` → 返回 **503 `sync_disabled`**（body 同时带 `retry_after_seconds: 1800` 与 `retry_after: 1800`，响应头 `Retry-After: 1800`）；随后 Bearer 鉴权（401 `unauthorized`）；再检查 `DB`（503 `database_unavailable`）。限流按 `device_id` 分桶，429 带 `rate_limited`、双 retry 字段与 `retry-after` 头。

### 5.1 `GET /v1/sync/pull`（≡ `/v1/sync/todos`）

Query 参数（未知键或重复键报 `unknown_field`）：

- `since_seq`：可选，默认 `0`。十进制数字（长度 1..15 位且 ≤ `Number.MAX_SAFE_INTEGER`），否则 400 `invalid_format`。
- `limit`：可选，**默认 50**，合法范围 **1..200**。**越界直接返回 400 `out_of_range`（服务端不裁剪成 200，也不静默回退 50）**，客户端必须自行传合法值。

正常 200：

```json
{
  "server_time_ms": 1766400000000,
  "items": [ /* TodoItem[]，按 server_seq ASC，含墓碑 */ ],
  "next_seq": 42,
  "has_more": false,
  "reset_required": false,
  "reset_reason": null
}
```

- `next_seq` 是本页最后一条的 `server_seq`；**本页为空时 `next_seq` 回显请求游标 `since_seq`**（客户端直接用 `next_seq` 更新本地游标即可）。
- 单页序列化字节预算：`48KB - 1024`（约 47KB），达到预算即截断当前页并置 `has_more`。
- 游标校验（`checkReset`）见 §6.3；触发 reset 时 HTTP 仍 200：

```json
{ "server_time_ms": 1766400000000, "items": [], "next_seq": 0, "has_more": false, "reset_required": true, "reset_reason": "cloud_cleared" }
```

### 5.2 `GET /v1/sync/snapshot?todo_seq=N&manifest_seq=M`

用于首屏/前台一次拉「增量待办页 + 当前清单」。Query 只允许 `todo_seq`、`manifest_seq`（可选默认 0，格式规则同 `since_seq`）。

200：

```json
{
  "server_time_ms": 1766400000000,
  "todo_seq": 45,
  "next_seq": 42,
  "todo_has_more": true,
  "reset_required": false,
  "reset_reason": null,
  "todos": [ /* TodoItem[] */ ],
  "mobile_manifest": { "seq": 3, "updated_at_ms": 1766400000000, "entries": [ { "id": "todo", "kind": "builtin", "name": "待办", "route": "todo" } ] }
}
```

- `todo_seq` 为当前全局 `sync_seq`（诊断/参考）；**客户端续拉游标必须使用 `next_seq`**（本页末条 `server_seq`，空页回显游标）。
- `todo_has_more` 为是否还有后续待办页；续拉用 `GET /v1/sync/pull?since_seq=<next_seq>&limit=...`。
- `manifest_seq` 参数仅做格式解析，**不参与过滤**；`mobile_manifest` 始终返回最新完整平铺清单。
- 单页待办字节预算：`max(4096, 48KB - manifestBytes - 1024)`（保证加清单整体 ≤ 约 48KB）。
- `reset_required` 为 true 时 `todos: []`、`next_seq: 0`，`mobile_manifest` 仍返回当前最新清单。

### 5.3 `POST /v1/sync/push`（≡ `/v1/sync/todos/push`）

- body ≤ 16KB；JSON 对象只允许 `ops` 一个顶层键；`ops` 长度 **1..20**；每项 `{ op_id: <UUID>, item: <客户端字段> }`（`op_id` 非 UUID 报 400 `invalid_body`）。

```json
// 200
{
  "server_time_ms": 1766400000000,
  "todo_seq": 45,
  "results": [
    { "op_id": "8b0e6c5a-....", "status": "applied", "item": { /* 服务端当前规范项（12 键） */ } }
  ]
}
```

- **`results[].status` 只有两种**：`"applied"`（该条落库生效，且当前行的 `last_op_id` 最终等于此 `op_id`）与 `"stale"`（因幂等重放或 LWW 落败，未以本次值覆盖；`item` 返回服务端当前规范项供客户端收敛）。
- **LWW 判定 SQL 条件**：`(updated_at_ms 更大) OR (updated_at_ms 相等且 op_id 字典序大于 last_op_id)`，且 `NOT EXISTS` 该 `(account_id, op_id)` 在 `sync_ops` 中。时间戳相同平局由 UUID 字典序决定，多设备可确定性收敛。
- **幂等与号段预留**：每批事务先为 `ops.length` 预留号段（`sync_seq` 增加 `ops.length`），`sync_ops` 插入成功才执行更新；`server_seq` 单调递增但 **stale 占用的号段不会回填**，因此 **`server_seq` 序列允许不连续空洞**。客户端严禁假设相邻条目 `server_seq` 相差 1；按 `server_seq > since_seq` 比较与翻页即可。
- `todo_seq` 字段仅为诊断/当前全局水位参考：**客户端不要用 push 返回的 `todo_seq` 直接推进本地拉取游标 `since_seq`**，否则同批/并发未拉取的其它设备变更会被跳过。拉取游标只根据 pull/snapshot 的 `next_seq` 推进。

### 5.4 `GET /v1/sync/mobile-manifest`（≡ `GET /v1/sync/manifest`）

200 返回平铺清单（默认未写入过时为 `{"seq":0,"updated_at_ms":0,"entries":[]}`）。无 query 参数要求。

### 5.5 `PUT /v1/sync/mobile-manifest`（≡ `PUT /v1/sync/manifest`）

- 请求体示例：`{ "entries": [ { "id": "todo" } ] }`（或 `{"entries":[]}` 清空清单）。
- 校验规则（精确口径）：
  - `entries` 必须是长度 **≤50** 的数组；**未知顶层键（含 `seq`）直接忽略**（不做乐观锁报错）。
  - 数组元素非对象、或缺少字符串类型 `id` → 400 `invalid_body`（`issues[].code = "invalid_type"`）。
  - `id` 不匹配正则 `/^[a-z0-9][a-z0-9._-]{0,63}$/` → 400 `invalid_body`（`issues[].code = "invalid_format"`，`issues[].field` 形如 `entries[0].id`）。
  - 重复 `id` 去重；**不在 `MOBILE_MANIFEST_ALLOWLIST` 白名单内的合法 `id` 静默丢弃（不返回 400）**。
  - 命中白名单的条目由服务端常量强制覆盖 `kind/name/route`，客户端无法伪造名称或路由。
  - 成功 200：每次 PUT 都把 `manifest_seq` **+1**（即使去重/过滤后内容相同也递增），更新 `manifest_updated_at_ms`，并返回**完整平铺清单 `{ seq, updated_at_ms, entries }`**。

### 5.6 `DELETE /v1/sync/data`

- **不读取请求体**（客户端用无 body 的 DELETE 调用；严禁发 `{}` 或 body 期待被解析）。
- query：允许**无参数**，或可选 `confirm=DELETE_CLOUD_SYNC_DATA`；出现任何其它 query 键返回 400 `invalid_body`（`issues: []`）；`confirm` 值不等于 `DELETE_CLOUD_SYNC_DATA` 返回 400 `invalid_body`（`issues:[{field:"confirm",code:"invalid_format",detail:"confirm value is invalid"}]`）。桌面 `relation_proxy` 也仅放行「无 query」或「`confirm=DELETE_CLOUD_SYNC_DATA`」。
- 行为（单事务）：删除本账号全部 `sync_items` 与 `sync_ops` 行；将 `sync_seq` 加 1，并把 **`tombstone_floor_seq` 设成新的 `sync_seq`**（关键：墓碑被物理删空后，旧游标必须收到 reset 而非拉到空增量误以为无事）；`manifest_seq+1` 且 `entries:[]`；保留 `accounts` 及其它表数据不动。
- 200 返回：`{ "ok": true, "head_seq": <新的 sync_seq> }`。
- 后续任何持非 0 旧游标的设备调用 pull/snapshot 都会收到 `reset_required: true, reset_reason: "cloud_cleared"`。桌面端收到 `cloud_cleared` 会**暂停自动 push** 并弹窗让用户确认，防止本地旧数据在用户不知情时重新灌回已清空的云端（恢复流程见 `docs/desktop-todo-sync.md`）。

---

## 6. 冲突、幂等、墓碑与无空洞 GC 水位

### 6.1 LWW、墓碑与时钟

1. 冲突模型为逐条 LWW：`updated_at_ms` 大者胜，相等时 `op_id` 字典序大者胜；不引入 CRDT。
2. 只有**用户显式删除**才产生 `deleted=true` 墓碑；跨午夜/日期滚动的历史归档**绝不打墓碑**，避免把仅属于时间展示逻辑的变化传播成删除。
3. 墓碑写入时强制 `summary=''`（物理清空标题），并设 `purge_after_ms = now + 90天`；普通行 `purge_after_ms = NULL`。远端较旧非删除项无法复活较新的墓碑（LWW 时间戳保护）。
4. 客户端时钟偏差：建议对比 `server_time_ms` 与本机时间，偏差 >5 分钟在 UI 提示校准系统时间；服务端对 `created_at`/`updated_at_ms` 的 5 分钟未来截断保护服务端水位。

### 6.2 `tombstone_floor_seq` 与 `H` / `S` 无空洞 GC 算法

- 清理函数 `runSyncGcIfDue` 节流间隔 **10 分钟**（依据 `sync_state.last_cleanup_ms`），在 pull/push 主请求成功提交后 best-effort 调用，任何 GC 异常吞掉不影响主请求成功返回；同时清理 `created_at_ms < now - 7天` 的 `sync_ops` 行。
- 记 `now` 为当前毫秒时间，**未过期墓碑**指 `deleted = 1 AND purge_after_ms IS NOT NULL AND purge_after_ms >= now` 的行：
  1. **计算 `H`**：`H = MIN(未过期墓碑的 server_seq) - 1`；若当前不存在未过期墓碑，则 `H = 当前 sync_seq`。
     含义：`server_seq <= H` 的所有行都不再有任何未过期墓碑需要保留，任何 `server_seq >= H + 1` 的墓碑都绝不可被 GC 误删。
  2. **挑选过期候选**：仅在存在 `deleted = 1 AND purge_after_ms < now AND server_seq <= H` 的行时才执行删除。记本次选中的过期墓碑中的**最大 `server_seq` 为 `S`**。
  3. **执行清理并推进 floor**：一次事务内删除所有 `server_seq <= S`（被选中清理覆盖的墓碑及更早的过期行），并执行 `tombstone_floor_seq = MAX(tombstone_floor_seq, S)`。
  4. **绝不空推 floor**：若本次没有删除任何过期墓碑（例如只有未过期墓碑），`tombstone_floor_seq` **保持不变**。
- **无空洞不变式（Invariant）**：任意时刻，物理清除过的墓碑 `server_seq` 全部满足 `server_seq <= tombstone_floor_seq`，且 `tombstone_floor_seq <= H + 1` 不会越过未过期墓碑。
  证明要点：`S <= H`，而 `H` 小于所有未过期墓碑的最小 `server_seq`，故 `server_seq <= S` 区间不含未过期墓碑；同时被删的过期墓碑全在 `<= S` 内，不存在「删了中间某些墓碑而 floor 却跨过了它们」的空洞。

### 6.3 `checkReset` 判定与客户端处置

对客户端非 0 游标 `c`（`c = since_seq` 或 snapshot 的 `todo_seq` 游标）：

| 条件 | 结果 | `reset_reason` | 客户端正确处置 |
| --- | --- | --- | --- |
| `c <= 0` | **永不 reset**（全量重建豁免） | 无 | 正常从 `since_seq=0` 全量拉取并做本地合并（LWW） |
| `c > sync_seq`（游标在未来，本地元数据异常或连错环境） | `reset_required: true` | `cursor_ahead` | 游标归 0，保留本地未同步 outbox 项，从 0 全量拉取后重放未推送 outbox（服务端 LWW 兜底） |
| `c < tombstone_floor_seq` 且 `floor == sync_seq` 且当前 `sync_items` 行数为 0 | `reset_required: true` | `cloud_cleared` | 判定云端刚被主动清空：客户端**暂停自动 push**，经用户明确确认后才游标归零全量重拉；绝不自动把本地旧待办推回云端 |
| `c < tombstone_floor_seq`（其它情况，即游标落后于墓碑保留水位） | `reset_required: true` | `retention_expired` | 游标归 0 全量重拉；本地 outbox 未推送修改保留并重放（重放前/后用 LWW 收敛） |

> 与 Track 2 Android 代码对接的关键提醒：预研中 Track 2 参考实现 `SyncEngine.rebuildFromServer()` 在循环里**不检查 `resetRequired`** 且遇 `!hasMore` 直接 break，若直接沿用会漏掉服务端下发的 `reset_required`（甚至把 reset 空页当成普通空页并保留 `next_seq=0` 后继续 push，引发数据错乱）。Track 2 接入本服务端时必须在拉取循环里**显式优先检查 `reset_required`**，并按上表三种 `reset_reason` 分支处理；`cloud_cleared` 必须加入与用户确认绑定的防回填逻辑。服务端已保证 `cursor = 0`（`since_seq=0` / `todo_seq=0`）永不 reset，因此「游标归零后重新拉取」的流程不会死循环。

### 6.4 客户端装包与隔离（400/413 自愈）

- 服务端契约上限：请求体 ≤ 16KB、单批 `ops` ≤ 20 条、`title` ≤ 4000 UTF-8B 等。
- 桌面客户端默认装包保守阈值：**贪心攒批 ≤20 条且 JSON body ≤ 12,000 字节**，给代理/Header 留出余量。
- 遇到 400 `invalid_body` / 413 `payload_too_large`：客户端二分批次重试直至单条；单条仍被拒时进入本地 **quarantine（隔离表）**，**保留本地完整标题与正文不被远端覆盖、同一内容签名（`content_sig`）不重复推送**，并在设置面板显示隔离条数，供用户修改标题后重试（见 `docs/desktop-todo-sync.md`）。
- 429 / 503：按 `retry_after`（秒）退避，不并发轰炸；401：单飞 `refresh` 后重试一次。

---

## 7. 桌面与 Android 客户端职责划分

- **Windows 桌面（本 Track 已实现）**：完整状态机、独立 keyring 会话、`todo_sync.rs` 合并/quarantine/两阶段 localStorage 提交、`chat_relay.rs` 纯内存桥接、设置页 UI 与 i18n、精确路由白名单代理 `relation_proxy.rs`。详见 `docs/desktop-todo-sync.md`。
- **Android（Track 2，独立工作树并行开发，本次未改 `android/`）**：
  - 复用 T-45 已有离线骨架思路（`SyncProtocol.kt` DTO、`TodoMerge` LWW、`EndpointPolicy` 端点策略、`HttpSyncApi`、`TodoRepository` outbox），但必须按本文档更新：
    1. `limit` 默认 50 且超界 400，不得传 0 或 >200；客户端发请求显式带合法 `limit`（建议 100 或 200）；
    2. 游标只用 `next_seq`/`server_seq`，不用 `todo_seq` 推进游标，不假设 `server_seq` 连续；
    3. 显式处理 `reset_required` 与三种 `reset_reason`（尤其 `cloud_cleared` 暂停 push 等用户确认）；
    4. 400/413 二分重试至单条隔离；401 单飞刷新 `device_token` 后重试一次（刷新后旧 token 立即失效）；
    5. manifest GET/PUT 响应均为平铺 `{seq, updated_at_ms, entries}`，PUT 响应内含完整 `entries`；
    6. 路线 A 聊天客户端（`/v1/chat-relay/messages` 发送 + 轮询 `GET` + `ack`/`DELETE`）由 Track 2 接入 Android 侧（端点策略需允许内测精确地址，正式包建议 `https://`）。详细聊天契约见下一节与 `docs/chat-relay-route-a.md`。

---

## 8. 路线 A 聊天中继协议（`/v1/chat-relay/*`，纯内存）

### 8.1 通用规则

- **路由清单（共 6 条）**：
  - `POST /v1/chat-relay/messages`（发送消息）
  - `GET /v1/chat-relay/messages/:request_id`（原发送设备查询状态/回复）
  - `DELETE /v1/chat-relay/messages/:request_id`（立即删除并清零）
  - `POST /v1/chat-relay/messages/:request_id/ack`（收到回复后确认并立即清零删除）
  - `POST /v1/chat-relay/poll`（PC 桥接拉取待处理消息，只能走这里拿正文）
  - `POST /v1/chat-relay/replies`（PC 桥接提交回复）
- 不在 `FROZEN_ENDPOINTS` 中；路径形状不匹配上述任一（如多余后缀、非 UUID 段非法格式）→ 404 `not_found`；`GET /messages/:id` 路径上发错方法（如 PUT/PATCH）返回 405 `method_not_allowed` 并带 `Allow` 头（`GET, DELETE` 等，POST ack/poll/replies 等仅 POST）。
- **开关与鉴权顺序**：先查 `CHAT_RELAY_ENABLED === "0"` → **503 `chat_relay_disabled`**（body 带 `retry_after_seconds: 300, retry_after: 300`，头 `Retry-After: 300`）；再 Bearer `authenticate`（401 `unauthorized`）。
- **正文校验**：UTF-8 字节数 ≤ **8192B**（超字节，或 HTTP 请求 body > 16KB → **413 `payload_too_large`**）；trim 后非空；禁止控制字符 `/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/`（**允许 `\t`、`\n`、`\r`**，禁 NUL 与其余 C0/C1 控制字符）。
- **归属隔离（强安全边界）**：`request_id` 非 UUID 返回 400 `invalid_body`；会话不存在、已过期淘汰、**或当前 Bearer 的 `device_id` 不是原发送方 `fromDeviceId`** → **一律返回 404 `not_found`**（不泄露「该 UUID 属于同账号另一台设备」这一存在性信息）。因此：
  - 手机（设备 A）发的消息，手机自己（设备 A）可以用 `GET /messages/:id` 查状态与回复；
  - **同账号的 PC（设备 B）用 `GET /messages/:id` 读设备 A 的消息会得到 404**，PC 获取用户正文**只能走 `POST /v1/chat-relay/poll`**。
- **关键时间参数（常量）**：
  - 请求正文 TTL：`CHAT_REQUEST_TTL_MS = 60_000`（60s），过期时间 `expires_at_ms = created_at_ms + 60_000`；
  - 回复正文 TTL：`CHAT_REPLY_TTL_MS = 60_000`，实际 `reply_expires_at_ms = min(repliedAtMs + 60s, session.expiresAtMs + 60s)`（回复保留 ≤60s，且不超过原文过期后 60s）；
  - 超时后空状态壳保留窗口：`CHAT_TIMEOUT_RETAIN_MS = 60_000`（保留 `status: "timeout"` 供发送方查询确认超时，超窗后整体从 Map 淘汰）；
  - PC 在线心跳窗口：**30,000ms**（任何一次 `POST /poll` 或 `POST /replies` 都会刷新该账号/桥的 `lastPcPollAtMs`）；
  - 单账号未回复且未过期会话队列上限：**20**（`CHAT_QUEUE_MAX_UNREPLIED = 20`）；
  - `processing` 重投间隔：**10,000ms**（`CHAT_PROCESSING_REDELIVER_MS = 10_000`）。
- **派生状态机（`deriveStatus`）**：查询方看到的 `status` 按以下优先级计算：
  1. 会话已是 `replied` → `"replied"`，且 `reply_text` 返回回复正文（在 `reply_expires_at_ms` 到期后清理/淘汰）；
  2. `now > expires_at_ms`（未回复且原文已超 60s）→ `"timeout"`，`reply_text` 为 `null`；
  3. PC 不在线（`!pcOnline`）→ `"pc_offline"`，`reply_text` 为 `null`（会话原文仍保留到 `expires_at_ms`，若 PC 在 60s 内上线仍能被拉走）；
  4. PC 在线且会话 `processing` → `"processing"`；否则 `"pending"`。

### 8.2 六个端点精确契约

1. **`POST /v1/chat-relay/messages`**
   - 允许键：`text`（必填）、`request_id`（可选 UUID；缺省服务端生成 UUID v4，统一转小写）。未声明键 → 400 `unknown_field`。
   - 去重/冲突：
     - 同一 `fromDeviceId` + 相同 `request_id`，会话未回复、未过期且**正文完全一致** → **200 去重**，返回 `{ "ok": true, "deduplicated": true, ...publicSessionPayload }`（不重复入队、不额外占用队列额度）；
     - 相同 `request_id` 但属于其它发送方、已过期、已回复或正文不一致 → **409 `request_conflict`**。
   - 队列满（单账号未回复且未过期会话数 ≥ 20）→ **429 `queue_full`**，`retry_after = 5`（秒），带 `Retry-After: 5`。
   - 新建成功 **200**：

```json
{
  "ok": true,
  "request_id": "<uuid>",
  "status": "pending 或 pc_offline",
  "pc_online": true,
  "reply_text": null,
  "created_at_ms": 1766400000000,
  "replied_at_ms": null,
  "expires_at_ms": 1766400060000,
  "reply_expires_at_ms": null
}
```

2. **`GET /v1/chat-relay/messages/:request_id`**
   - 仅原发送设备可访问，返回 **200 平铺 `publicSessionPayload`**（**注意顶层没有 `ok` 字段**）：
     `{ "request_id", "status", "pc_online", "reply_text", "created_at_ms", "replied_at_ms", "expires_at_ms", "reply_expires_at_ms" }`。
   - 状态轮询建议：手机端间隔 1.5–3s 查询；看到 `status == "replied"` 且 `reply_text != null` 后展示回复，**立即调用 `ack`** 释放回复内存；看到 `pc_offline`/`timeout` 在 UI 提示用户「电脑不在线/回复超时」并允许重发。

3. **`DELETE /v1/chat-relay/messages/:request_id`** 与 **`POST /v1/chat-relay/messages/:request_id/ack`**
   - 仅原发送设备可访问（404 规则同上）。`ack` 请求体允许为空或 `{}`（≤2048B；额外键报 400 `unknown_field`）。
   - 两者效果相同：立即将会话 `text` 与 `replyText` 清空并从内存 Map **删除该会话**，返回 200 `{ "ok": true, "deleted": true, "request_id": "<uuid>" }`。之后原发送方再次 `GET` 该 ID 会得 404（因此客户端必须在 `ack` 前已把回复渲染到本地 UI）。

4. **`POST /v1/chat-relay/poll`**（PC 桥接调用）
   - body 为空，或 JSON 对象 `{"limit": 1..20}`（整数，缺省默认 **5**，body ≤4096B，未知键 → `unknown_field`，`limit` 越界 → `invalid_body`）。
   - 更新 PC 心跳（`lastPcPollAtMs = now`），置 `pc_online: true`。
   - 挑选状态为 `pending` 或 `processing`、未过期、`text` 非空，且（首次投递或距上次投递时间 ≥ **10,000ms**）的会话；按 `createdAtMs` 升序再 `requestId` 升序排序，最多取 `limit` 条；被挑中的会话标记为 `processing` 并记录本次投递时间。
   - **at-least-once 语义**：若 PC 处理超时/崩溃未提交回复，10s 后该消息会再次出现在 `poll` 结果中，桌面桥**必须按 `request_id` 做本机幂等去重/并发去重**，且 `POST /replies` 对已 `replied` 的重复提交返回去重成功。
   - 200 返回：

```json
{
  "ok": true,
  "server_time_ms": 1766400000000,
  "pc_online": true,
  "messages": [
    { "request_id": "<uuid>", "text": "<用户原文>", "from_device_id": "<uuid>", "created_at_ms": 1766400000000, "expires_at_ms": 1766400060000 }
  ]
}
```

5. **`POST /v1/chat-relay/replies`**（PC 桥接调用）
   - 键：只允许 `request_id`（UUID）与 `text`（PC 回复正文，同样 ≤8192B、禁控制字符、trim 非空）。非空对象校验同前。调用成功会刷新 PC 心跳。
   - **注意：PC 调用 `replies` 不校验 `fromDeviceId`（因为 PC 不是原发送设备），会话只要存在于内存且 `request_id` 匹配即可回复**；非存在 ID 返回 404 `not_found`。
   - 分支响应（**三种都返回 HTTP 200**，客户端靠 `ok`/`status` 区分！）：
     - 首次正常回复：200 `{ "ok": true, "request_id", "status": "replied", "reply_expires_at_ms": <ms> }`。同时**立即执行 `session.text = ""` 把用户原文清零**，内存中只保留 `replyText` 直到回复 TTL/ack。
     - 重复回复（会话已 `replied`）：200 `{ "ok": true, "deduplicated": true, "request_id", "status": "replied", "reply_expires_at_ms" }`（忽略第二次的正文，不覆盖首次回复）。
     - 会话已过期或原文已为空（超过 60s 才生成完回复）：**HTTP 200** `{ "ok": false, "request_id", "status": "timeout", "reason": "reply_expired" }`（PC 应静默丢弃本次回复，不重试投递，不回传错误堆栈）。

---

## 9. 完整错误码与限流表

### 9.1 错误码对照表

| HTTP | `error.code`（顶层） | 典型来源与说明 | 客户端动作 |
| --- | --- | --- | --- |
| 400 | `invalid_body` | 同步参数校验失败（看 `error.issues` 中 `invalid_type`/`invalid_format`/`out_of_range`/`unknown_field`/`missing_field`）；或聊天参数/JSON 非对象/控制字符/`limit` 越界/`ack` 体非法 | 修正参数；同步若单条仍报 400 进本地 quarantine 隔离，不盲目重试 |
| 400 | `invalid_json` | 同步/`readJsonBody` 空请求体或非合法 JSON | 检查 JSON 序列化；`DELETE /v1/sync/data` 不要带 body |
| 400 | `unknown_field` | **聊天接口**出现未声明顶层键（`issues[].field="body"`） | 检查客户端是否多发 `seq`/多余元数据字段 |
| 401 | `unauthorized` | 缺少/无效/已撤销 `Bearer device_token`，或 `/v1/auth/refresh` 的 `refresh_token` 失效 | 用 refresh_token 单飞刷新拿新 `device_token` 重试 1 次；仍 401 则清 token 转待登录 |
| 403 | `registration_disabled` | `/v2/auth/register` 且 `ACCOUNT_V2_REGISTER_ENABLED != "1"`（默认关闭） | 不开放公网注册；提示内测找管理员用 `provision-account.mjs` 预置账号 |
| 403 | `forbidden` 等既有业务码 | 其它既有关系接口权限拒绝（非同步正常路径） | 停止重试并按业务提示处理 |
| 404 | `not_found` | 未知同步/聊天路由；聊天会话不存在、已淘汰、被 ack/DELETE 删除，或**非原发送设备查询会话**（刻意不区分 403/404 防枚举） | 聊天端视为已失效/已结束，不重试 GET；需要则重新发新 `request_id` |
| 405 | `method_not_allowed` | 已知路由 HTTP 方法不符（带 `Allow` 响应头） | 修正 HTTP 方法 |
| 409 | `request_conflict` | 聊天 `request_id` 冲突（其它会话占用/正文不同/已回复或已过期后重用同 ID） | 生成新 UUID 作为 `request_id` 重发 |
| 409 | `registration_unavailable` | `/v2/auth/register` 达到 `MAX_ACCOUNTS` 或并发冲突（公网注册默认关闭） | 不自动重试 |
| 413 | `payload_too_large` | 请求体 >16KB，或聊天 `text` >8192B | 同步批次二分；聊天端提示消息过长、截断后由用户重发 |
| 426 | `upgrade_required` | 旧 `/v1/auth/register`（非引导态）与 `/v1/relations/invite|accept`（T-56 冻结升级） | 走 v2 登录或新配对码流程 |
| 429 | `rate_limited` | 同步/聊天/登录/刷新限流触发；带 `Retry-After` 头，且 body 同时有 `retry_after_seconds` 与 `retry_after`（秒） | 按 `retry_after` 秒退避，单飞限频，不并发重试 |
| 429 | `queue_full` | 聊天单账号未回复未过期会话数 ≥ 20（retry = 5s） | 提示「电脑待处理消息过多，请稍后再发」，按 5s 后重试，由用户主动触发 |
| 503 | `sync_disabled` | `SYNC_ENABLED="0"`（Level 0 止损开关），`retry_after` = 1800s（30 分钟） | 保留本地数据与 outbox，按退避/手动重试，停止高频拉取 |
| 503 | `chat_relay_disabled` | `CHAT_RELAY_ENABLED="0"`，`retry_after` = 300s（5 分钟） | 提示聊天中继未开启，30s–60s 以上再试 |
| 503 | `accounts_disabled` | `ACCOUNT_V2_ENABLED != "1"` 时调 `/v2/auth/*` | 检查服务端 env 配置 |
| 503 | `database_unavailable` | `DB` 未绑定/数据库不可用 | 保留本地状态稍后重试；运维查 `/readyz` 与磁盘 |
| 503 | `invalid_configuration` | `MAX_ACCOUNTS` 非数字等环境配置错误 | 运维修正 env |
| 500 | `internal_error` | 未预期内部异常（message 为静态英文或中文固定文案，绝不带堆栈/SQL/用户输入） | 按退避重试；运维查 journal（只含 `error_name` 等静态字段） |

### 9.2 限流桶一览（窗口单位：秒；键按账号/设备/IP 维度）

| 功能 | 桶键前缀 / 维度 | 上限 / 窗口 |
| --- | --- | --- |
| 同步 push | `sync:push`（按 `device_id`） | 30 / 60s |
| 同步读（pull / snapshot / manifest GET） | `sync:read`（按 `device_id`） | 60 / 60s |
| manifest PUT | `sync:manifest`（按 `device_id`） | 20 / 60s |
| 清除云端数据 `DELETE /sync/data` | `sync:clear`（按 `device_id`） | 5 / 300s |
| 聊天所有接口共享 IP 桶 | `chat:ip`（按 IP 哈希截断） | 300 / 60s |
| 聊天发送 `POST /messages` | `chat:send:dev`（按 device）+ `chat:send:acct`（按 account） | 30 / 60s（设备）+ 60 / 60s（账号） |
| 聊天读/删除/确认（`GET`/`DELETE`/`ack`） | `chat:read:dev`（按 device） | 180 / 60s |
| 聊天 PC 桥（`poll` / `replies`） | `chat:pc:dev`（按 device） | 120 / 60s |
| `/v2/auth/login` | `account:login:global` / `ip` / `id:<uuid>` | 1000 / 600s；10 / 600s；10 / 600s |
| `/v1/auth/refresh` | `refresh:global` / `refresh:ip` | 10000 / 600s；30 / 600s |

> 注意：聊天限流会复用既有 `rate_limits` 表存**计数桶（哈希 key + 计数器）**，这是聊天功能唯一的 SQLite 写入；**聊天正文与回复正文绝不进 `rate_limits` 或任何其它表/文件/KV/日志**。测试辅助函数 `_inspectChatRelayMemoryForTests()` 仅供单测检查内存中的 `bucketCount/sessionCount/userTextBytes/replyTextBytes`。

### 9.3 内测明文 `http://119.91.31.134:8787` 风险披露（必读）

1. 桌面 `relation_proxy` 只为精确字符串 `http://119.91.31.134:8787` 开了内测明文白名单（可用 `MALTESE_RELATION_ALLOW_BETA_CLEARTEXT=0` 或 `"false"` 立即关闭，关闭后非回环 HTTP 全拒）。其他非回环 HTTP 地址仍硬拒。
2. 服务端**不直接裸奔 `0.0.0.0`**：进程仍监听 `127.0.0.1`（如 `PORT=18787`），由 Nginx 监听公网端口并反代，腾讯云安全组 8787 入站来源**只填内测成员公网 IP 白名单**，禁止长期对 `0.0.0.0/0` 开放明文。
3. **风险**：即便有安全组白名单，链路上（运营商/出口 Wi-Fi）若被中间人嗅探或劫持：
   - `/v2/auth/login` 的 `password` 与响应中的 `device_token`/`refresh_token` 明文可见 → 账号与同步数据可被接管；
   - `Bearer` 头与拉取的待办 `title`（`summary`）明文可见；
   - 攻击者可篡改同步响应，借 LWW `updated_at_ms` 覆盖或伪造墓碑删除待办；
   - 路线 A 聊天正文在 HTTP 链路上也会明文可见（服务端虽 ≤60s 纯内存不落库，但**链路明文不等于全链路保密**）。
4. **缓解与期限**：安全组 IP 白名单只能限制来源 IP、**不能加密内容**；内测明文仅限短期封闭内测，正式上线前必须收口为 `https://`（域名 + 有效证书反代到 `127.0.0.1`），届时关闭 `MALTESE_RELATION_ALLOW_BETA_CLEARTEXT` 并在客户端配置 HTTPS 地址。

## 10. 版本与兼容

- 响应新增字段必须向后兼容：客户端解析 JSON 应忽略未知键（Android `ignoreUnknownKeys = true`）；客户端发送请求则严格遵守白名单字段（多发字段会被服务端拒绝或忽略，见上文各接口规则）。
- `x-maltese-app-version` 与 `x-maltese-platform` 请求头仅用于设备审计字段记录，不作为强校验。
- 破坏性语义变更须新增路径前缀（如 `/v2/sync/*`）或显式版本协商，不得静默修改 `/v1` 字段含义。
