# T-45 Android 待办同步协议（2.1.1 MVP）

> 日期：2026-12-22 · 基线：`release 4ba74bd`（分支 `maolouis/t45-android-mvp-211`）
> 状态：**契约冻结草案**。Android 客户端骨架（`android/`）已按本契约实现协议模型、LWW 合并、端点安全策略与 HTTP 客户端并通过 JVM 单测；`relation-worker` 侧的 `/v1/sync/*` 路由与 `0005_sync.sql` 迁移**尚未落地**（需先按预研 §3.5 获批修改 schema 红线，另行排期实现）。本分支**未改动** `relation-worker/` 任何文件，`0001`–`0004` 的禁表/禁列约束继续有效。
> 关联文档：T-45 预研报告（`F:\temp\maltese-research-t45-20261222\RESEARCH.md`）、`docs/research-android-link.md`、`docs/relation-session-privacy.md`、`android/README.md`。

## 1. 范围

**本协议负责**（全部位于 `relation-worker` 同进程、同账号域、独立表/独立路由/独立限流）：

- 待办（Todo）双向同步：拉取快照/增量、推送本地变更（新增/编辑/勾选完成/删除墓碑）；
- 移动端插件清单：桌面端计算并上传「手机可见清单」，Android 拉取用于占位页展示；
- 复用既有账号 v2 鉴权（`/v2/auth/login|recover|attach`、`/v1/auth/refresh`、`DELETE /v1/devices/:id`）。

**明确不做**（延期/禁止）：

| 项 | 结论 |
| --- | --- |
| 基础聊天（T-45 第 ⑤ 项） | 延期至 2.1.2+（PC 桥接方案）；本协议不定义任何聊天/消息接口与表 |
| 桌面 `8080` 本地模型服务 | 不接入、不暴露；不是同步服务 |
| 局域网直连 PC / 开放本机端口 | 禁止；客户端不监听任何端口 |
| 待办归档、每日笔记、日记、剪贴板、通知 | 不同步 |
| 插件 HTML / 命令 / 设置 / 凭据 | 不同步，清单只允许 `id/name/kind/route` |
| 公众注册 / 多用户开放（T-20） | 不在本期；沿用 ≤20 账号闭门内测 |

### 1.1 隐私边界（允许上云 vs 禁止）

| 类别 | 仅用户开启同步后允许上传 | 明确禁止上传/下发 |
| --- | --- | --- |
| 身份 | `account_id`、`device_id/name/platform/app_version`（既有账号体系） | PC 的 relation/DSH/模型 token、cookie、恢复码明文、Keystore/DPAPI 内容 |
| 待办 | `id/title/completed/created_at/completed_at/started_at/active_since/elapsed_ms/updated_at_ms/deleted`（及服务端生成的 `server_seq`、审计 `updated_by_device_id`） | `daily_note`、`archives`、日记、`save_directory`、Markdown 导出内容 |
| 插件 | 手机可见条目的 `id/name/kind/route`、`seq` | 插件 HTML/JS/命令/args/设置/路径/凭据/截图 |
| 聊天 | **无（本期不同步）** | `focusd-island-pet-chat-messages`、prompt/回复/图片/语音、模型配置/key |

## 2. 传输与通用约定

- **Base URL**：由用户显式配置，不内置任何私有端点或密钥（Android `BuildConfig.DEFAULT_SYNC_BASE_URL` 为空串）。
- **HTTPS-only**：非回环地址必须 `https://`（TLS 1.2+、可信证书、校验证书/主机名）；`relation-worker` 非回环监听必须配置 `TLS_CERT_PATH/TLS_KEY_PATH`，否则启动即 `ConfigError`。
- **调试期例外**：仅 Android **debug** 构建允许回环/模拟器宿主地址的 `http://`（`127.0.0.1`、`localhost`、`10.0.2.2`），与 `app/src/debug/res/xml/network_security_config.xml` 白名单一致；release 构建与正式服务端一律禁止明文（`usesCleartextTraffic="false"` + `base-config cleartextTrafficPermitted="false"`）。
- **路径前缀**：`/v1/sync/*`；方法仅 `GET/POST/PUT/DELETE`（与桌面 `relation_proxy` 的 `parse_method` 白名单一致）。
- **编码**：JSON UTF-8；字段名一律 `snake_case`；时间戳一律 int64 毫秒（UTC epoch ms）。
- **鉴权**：`Authorization: Bearer <device_token>`（除登录/刷新外全部必填）。设备平台与版本通过请求头声明：`x-maltese-platform: android`、`x-maltese-app-version: 0.1.0-mvp`（服务端优先读头，缺省按既有 `detectPlatform` 兼容）。
- **请求/响应上限**：请求体 ≤ **16KB**；响应 ≤ **64KB**；超出返回 `413 payload_too_large`（服务端生成）。
- **统一错误信封**（复用现有 `ErrorEnvelope`）：

```json
{ "error": { "code": "rate_limited", "message": "Too many requests.", "retry_after": 30, "request_id": "req-abc" } }
```

| HTTP | `code` | 客户端处理（Android） |
| --- | --- | --- |
| 400 | `invalid_body` | 提示"同步数据格式不合法"，不重试 |
| 401 | `unauthorized` | 停止同步、提示"登录已失效，请重新登录"（后续接入登录页） |
| 403 / 404 | `forbidden` / `not_found` | 提示端点/权限配置错误 |
| 413 | `payload_too_large` | 提示"单批同步数据过大"，减小批次；不重试 |
| 429 | `rate_limited`（带 `retry_after` 秒） | 显示倒计时/稍后重试，不自动轰炸 |
| 5xx / 网络不可达 | `server_error` / `network_error` | 保留 outbox，指数退避重试（1s/2s/4s… 上限 5 分钟）；UI 显示离线提示与本地缓存 |

- **限流**（复用 `consumeRateLimit`，按设备维度）：push ≤30 次/分钟；snapshot/pull ≤60 次/分钟；manifest PUT ≤20 次/分钟。

## 3. 鉴权契约（复用账号 v2）

1. **登录**：`POST /v2/auth/login`

```json
// 请求
{ "account_id": "00000000-0000-0000-0000-000000000001", "device_name": "Android · Pixel", "password": "..." }
// 响应 200
{ "account_id": "...", "device_id": "...", "device_token": "...", "refresh_token": "..." }
```

   - `account_id` 必须是 UUID；`device_name` ≤ 32 字符（如 `Android · <Build.MODEL>`）；密码只在校验期间驻留内存，成功后立即清空。
   - 服务端只存 `device_token` / `refresh_token` 的 SHA-256；`detectPlatform` 已支持 `android`。

2. **刷新**：`POST /v1/auth/refresh` 用 `refresh_token` 轮换 `device_token`；401 时客户端刷新并重试一次，仍失败则清本地 token 并回到未登录态。
3. **撤销**：`DELETE /v1/devices/:id`（登出时撤销本设备）；账号 `recover` 会撤销该账号全部设备，客户端需优雅回到登录页、不白屏不崩溃。
4. **独立设备会话**：桌面端与 Android **各自**调用登录获取自己的设备令牌；**禁止**把 PC 的 `maltese-relation:session`、`dsh-api-token.txt`、本地模型 key/URL 上传或下发给其他端。
5. **客户端存储**（S7 落地）：Android 用 Keystore 派生 AES-GCM 加密后存 DataStore/SharedPreferences；`android:allowBackup="false"`；不写日志、不进备份。
6. **当前骨架现状**：登录页与令牌存储尚未接入；`TodoRepository.currentDeviceToken()` 恒为 `null` —— 未登录时不发任何网络请求，仅本地离线存储。

## 4. 数据模型

### 4.1 `TodoItem`

| 字段 | 类型 | 约束/说明 |
| --- | --- | --- |
| `id` | string | 1..96；客户端生成（Android：`android-<uuid>`；兼容既有 `pinned-*`）；服务端按 `(account_id, id)` 主键 |
| `title` | string | 去首尾空白后 1..500；禁止控制字符/NUL；纯文本，不解释 HTML |
| `completed` | bool | 是否完成 |
| `created_at` | int64 ms | 创建时间 |
| `completed_at` | int64 ms \| null | 完成时间；取消完成时置 `null` |
| `started_at` | int64 ms \| null | 首次开始时间（Android MVP 不改，原样回传） |
| `active_since` | int64 ms \| null | 当前计时起点（Android MVP 不改，原样回传） |
| `elapsed_ms` | int64 ≥0 | 累计计时毫秒（Android MVP 不改，原样回传） |
| `updated_at_ms` | int64 ms | 每次本地变更写入；LWW 依据 |
| `deleted` | bool | 墓碑；删除不物理删行，保留 90 天后清理 |
| `server_seq` | int64 | **服务端**账号级单调递增序号；客户端拉取游标；push 时忽略客户端值 |
| `updated_by_device_id` | string \| null | **服务端**审计：最后写入设备；仅返回给本账号设备 |

### 4.2 `MobileManifestEntry`

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `id` | string | `[a-z0-9._-]{1,64}`（内置项为 `todo`） |
| `name` | string | 1..64，纯文本展示名 |
| `kind` | string | `builtin` \| `plugin` |
| `route` | string | 枚举：`todo` 或 `plugin:<id>` |

清单条目上限 50 条；整个清单响应 ≤ 4KB。

### 4.3 服务端表（`0005_sync.sql`，仅设计，尚未实现）

- `sync_todos(account_id, todo_id, title, completed, created_at, completed_at, started_at, active_since, elapsed_ms, updated_at_ms, last_op_id, deleted, server_seq, updated_by_device_id, PRIMARY KEY(account_id, todo_id))`
- `sync_state(account_id PRIMARY KEY, todo_seq, manifest_seq, manifest_json, manifest_updated_at_ms)`
- `sync_ops(account_id, op_id, result_json, created_at, PRIMARY KEY(account_id, op_id))`（幂等重放，7 天清理）
- 索引：`idx_sync_todos_seq(account_id, server_seq)`；单账号待办上限 2000 条。
- 约束：只允许 `0005_sync.sql` 新增 `sync_*` 表；`0001`–`0004` 的 `todos` 等禁表与 `message/body/content/clipboard/notification/path/html/markdown` 等禁列**保持不变**；`tests/schema.test.ts` 以白名单方式放行 0005 的 `sync_*` 表与上表列；日志只记 route/status/latency/request_id/条数，不记 body/title/token。

## 5. 接口

### 5.1 `GET /v1/sync/snapshot?todo_seq=N&manifest_seq=M`

首屏/前台同步一次拉取增量 + 清单。查询参数仅允许 `todo_seq`、`manifest_seq`（十进制，≤10 位；缺省 0）。

```json
// 200
{
  "server_time_ms": 1766400000000,
  "todo_seq": 42,
  "todo_has_more": false,
  "todos": [
    { "id": "t-1", "title": "写周报", "completed": false, "created_at": 1766400000000,
      "completed_at": null, "started_at": null, "active_since": null, "elapsed_ms": 0,
      "updated_at_ms": 1766400000000, "deleted": false, "server_seq": 41, "updated_by_device_id": "dev-a" }
  ],
  "mobile_manifest": { "seq": 3, "updated_at_ms": 1766400000000, "entries": [
    { "id": "todo", "name": "待办", "kind": "builtin", "route": "todo" }
  ] }
}
```

- `todos` 按 `server_seq ASC`，单页 ≤200 条；超过返回 `todo_has_more: true`，客户端用 5.2 续拉。
- 响应 ≤64KB。
- Android 客户端：`HttpSyncApi.snapshot()` / `SnapshotResponse`。

### 5.2 `GET /v1/sync/todos?since_seq=N&limit=200`

增量拉取（含墓碑）。`since_seq` 必填（0 = 全量）；`limit` 1..200（越界按上限裁剪）。

```json
// 200
{ "server_time_ms": 1766400000000, "items": [ /* TodoItem[] 含 deleted=true 墓碑 */ ],
  "next_seq": 42, "has_more": false, "reset_required": false }
```

- `reset_required: true`：游标早于墓碑保留期，客户端清空本地已同步数据后全量重拉（先重放本地 outbox）。

### 5.3 `POST /v1/sync/todos/push`

推送本地变更（新增/编辑/完成/删除墓碑），单批 ≤20 条且 body ≤16KB。

```json
// 请求
{ "ops": [ { "op_id": "8b0e6c5a-...", "item": { "id": "android-...", "title": "买牛奶", "completed": false,
  "created_at": 1766400000000, "completed_at": null, "started_at": null, "active_since": null,
  "elapsed_ms": 0, "updated_at_ms": 1766400000000, "deleted": false } } ] }

// 200
{ "server_time_ms": 1766400000000, "todo_seq": 43,
  "results": [ { "op_id": "8b0e6c5a-...", "status": "applied",
    "item": { /* 服务端规范项，含 server_seq / updated_by_device_id */ } } ] }
```

- **幂等**：重复 `op_id` 直接返回上次结果（7 天内）；`op_id` 为 UUID。
- **LWW**：仅当 `(item.updated_at_ms, op_id)` 大于当前行 `(updated_at_ms, last_op_id)` 才覆盖并 `applied`；否则 `stale` 并返回当前规范项让客户端收敛。
- 服务端忽略请求项中的 `server_seq` / `updated_by_device_id`；`title` 校验失败返回 `400 invalid_body`。
- 客户端：`HttpSyncApi.push()`，本地在发送前即校验批次/标题/体积（`invalid_body` / `payload_too_large`）。

### 5.4 `GET /v1/sync/mobile-manifest`

```json
// 200
{ "seq": 3, "updated_at_ms": 1766400000000, "entries": [ { "id": "todo", "name": "待办", "kind": "builtin", "route": "todo" } ] }
```

### 5.5 `PUT /v1/sync/mobile-manifest`

桌面端替换清单（由桌面端计算：内置 `todo` 固定进入；`chat` 2.1.1 不进入；插件项需已安装 + 未停用 + 页签可见 + manifest `platforms` 含 `android`）。服务端只做白名单字段/长度校验与 `seq` 自增。

```json
// 请求（可选 seq 用于并发检测）
{ "seq": 3, "entries": [ { "id": "todo", "name": "待办", "kind": "builtin", "route": "todo" } ] }
// 200
{ "seq": 4, "updated_at_ms": 1766400000000 }
```

拒绝任何 HTML/路径/凭据/超长字段（`400 invalid_body`）。

### 5.6 `DELETE /v1/sync/data`

用户主动清除云端同步数据：删除本账号 `sync_todos/sync_ops/sync_state` 行。`200 { "ok": true }`。

## 6. 冲突、幂等、墓碑、时钟

1. **冲突模型**：逐条 LWW（`updated_at_ms` 毫秒 + `op_id` 平局裁决），不引入 CRDT。
2. **客户端应用远端**（`TodoMerge.merge`）：按 `id` upsert；远端 `updated_at_ms` 更大才覆盖本地；相等时比较 `server_seq`；本地未同步的更新（outbox 中）不会被较旧远端覆盖。
3. **push 响应**（`TodoMerge.applyPushResults`）：`stale` → 用服务端规范项覆盖本地；`applied` → 仅更新 `server_seq` / `updated_by_device_id`。
4. **墓碑**：`deleted=true` 不出现在 UI；远端较旧的非删除版本不能复活墓碑；墓碑保留 90 天；`sync_ops` 保留 7 天。
5. **时钟偏差**：客户端比较 `server_time_ms` 与本机时间，偏差 >5 分钟提示「检测到本机时间偏差，请校准系统时间」（`SyncPlanner.shouldWarnClockSkew`）。

## 7. Android 客户端同步流程（离线优先）

1. **本地写入**（`TodoRepository.addTodo/toggleTodo/deleteTodo`）：立即更新内存 + DataStore + 小组件缓存，并向 outbox 追加 `{op_id: UUID, item}`；随后若已配置端点且未同步则立即尝试推送。
2. **拉取**：登录后/前台 `onForeground`/手动「立即同步」/WorkManager 每 30 分钟（仅已配置同步时登记、网络连接约束）：先按每批 20 条推送 outbox（`applied`/`stale` 均从 outbox 移除），再 `snapshot(cursor)`，`todo_has_more` 时循环 `pullTodos(next_seq)`（最多 20 页防死循环），更新游标与清单。
3. **失败处理**：网络错误或 5xx → 保留 outbox、状态置 `Error`、WorkManager `Result.retry()`；401/400/413/429 → 显示对应中文提示，不盲目重试。
4. **UI 状态**（`TodoScreen` 顶部状态卡）：未配置/已配置未同步/同步中/已同步（含时间、时钟偏差提示）/离线失败（含重试提示）+ 明确断线提示条「当前无法连接同步服务：已显示本地缓存，恢复后会自动重试」；不白屏、不阻塞本地操作。
5. **小组件**（`TodoWidgetProvider`）：App 每次数据/状态变化后写 `maltese_widget_cache`（待完成计数 + 同步状态文案）并 `updateAppWidget`；`onUpdate` 只读本地缓存，不联网。
6. **Wi-Fi/流量与功耗**：不常驻前台服务、不保活 WebSocket、不接入 FCM/厂商推送；后续 WLAN-only 偏好留给设置迭代。

### 7.1 代码与测试映射（`android/app/src/`）

| 协议点 | 实现 | JVM 单测 |
| --- | --- | --- |
| DTO / snake_case / 忽略未知字段 | `main/java/com/maltese/pet/sync/SyncProtocol.kt` | `test/.../SyncProtocolSerializationTest.kt` |
| LWW / 墓碑 / outbox 批次 / 时钟偏差 | `sync/TodoMerge.kt`（`TodoMerge`、`SyncPlanner`） | `test/.../TodoMergeTest.kt` |
| 端点 https-only / 调试回环策略 | `sync/EndpointPolicy.kt` | `test/.../EndpointPolicyTest.kt` |
| HTTP 客户端 / 鉴权头 / 错误映射 / 限流重试提示 | `sync/SyncApi.kt`（`HttpSyncApi`） | `test/.../HttpSyncApiTest.kt`（MockWebServer） |
| 状态机 / 离线缓存 / WorkManager | `sync/SyncStatus.kt`、`data/TodoRepository.kt`、`work/TodoSyncWorker.kt` | 由上述纯逻辑单测覆盖 |

## 8. Android 客户端侧要求（S7–S10 后续）

- **S7**：登录页（端点/账号 ID/密码/设备名）、`/v2/auth/login`、401 自动刷新一次、Keystore 加密令牌、`allowBackup=false` 核对、成功/失败/429/5xx 文案。
- **S8**：`updated_at_ms` 在全部本地变更路径生效、真实双端双向验证、杀进程重启数据不丢。
- **S9**：插件页改为渲染 `/v1/sync/mobile-manifest` 清单（空态「桌面还没有启用的手机插件」）。
- **S10**：小组件 `ViewFlipper` 关键帧动画（待机/开心两态、4–6 帧、静态兜底、点击深链、真机电量记录）。
- **S1 服务端**：按 §4.3 落 `0005_sync.sql` 与 `/v1/sync/*` 前，需用户明确批准修改 `relation-worker` schema 红线；本文件仅为契约依据，不代表服务端已实现。

## 9. 版本与兼容

- 协议版本随 `/v1/sync/*` 路径演进；新增响应字段必须向后兼容（客户端 `ignoreUnknownKeys=true`）。
- 客户端 `x-maltese-app-version` 仅用于审计与灰度，不作为强校验。
- 破坏性变更必须新增路径前缀（如 `/v2/sync/*`）或经版本协商，不得静默改字段语义。