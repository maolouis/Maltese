# Maltese Android 同步、鉴权与路线 A 聊天协议（v2.1.2 · T-70）

> 更新日期：2026-12-23 · 分支：`maolouis/t70-android-app-212` · 基线：`bf3deef`（T-64 基线，`v2.1.1`）
> 适用客户端：`android/`（包名 `com.maltese.pet`，应用内展示版本 `versionName = 0.1.0-mvp`、`versionCode = 1` 按仓库规则本期不升版本号；交付文件名中的 `0.2.0-t70` 仅为候选包命名）。
> 关联文档：[`android/README.md`](../android/README.md)、[`docs/research-android-link.md`](./research-android-link.md)、[`docs/relation-session-privacy.md`](./relation-session-privacy.md)。

## 1. 本期范围与验证状态（如实声明）

T-70 Track 2 在 T-45 Android 骨架上完成 2.1.2 客户端闭环：

1. **桌面小组件修复与交互闭环**：`TodoWidgetProvider` `android:exported="true"`（AppWidgetHost 跨进程绑定要求）、`exported` 配置与 `previewImage` 预览图、小狗头像（`duo.png`）+ 待完成计数胶囊 + 5 行静态插槽 + 状态/「还有 N 条」+ 空态、每个点击目标独立 `requestCode` 的 `PendingIntent`；「待办」与「我的」双入口「添加桌面小组件」按钮（Pin 前后实例差集诚实判定 + 不支持机型手动图文教程）。
2. **官方视觉复用**：启动图标与 adaptive 前景复用桌面 `src-tauri/icons/icon.png` 白卡双狗图；小组件头像复用 `assets/pets/avatars/duo.png`（生成脚本位于 `android/scripts/`，不修改仓库根 `scripts/` 或素材源文件）。
3. **登录与鉴权闭环**：`POST /v2/auth/login`（严格 3 字段）+ Android Keystore AES-256-GCM 令牌盒（SharedPreferences 只存密文）+ 401 单飞 refresh + 不可恢复 401 进入 `NeedsLogin` 停止后台同步 + 登出二次确认并撤销设备、清除本机该账号命名空间。
4. **同步缺陷全修复**：QA D1–D13 与 NEW-1/NEW-2（并覆盖 NEW-3/NEW-4）、12KB UTF-8 分包 + 413/400 二分与单条毒丸隔离、`account_id` 命名空间隔离、精确白名单 `http://119.91.31.134:8787` 与默认端点「腾讯云官方同步（内测）」及明文风险提示、`PluginsScreen` 真实 `manifestEntries`（删除 3 个假开关）、`TodoScreen` 删除入口打通墓碑链路、清除云端数据二次确认。
5. **路线 A 基础聊天 Tab**：对接 `/v1/chat-relay/*`，纯内存零落库、1s 轮询 + 本地打字机、PC 离线显示「电脑不在线，无法回复」；同时兼容协调者冻结契约与 Track 1 实际 `/messages` 会话契约（见 §8）。

### 1.1 验证边界（未验证项不声称通过）

- **JVM 单测与离线构建已通过**：全 F 盘环境变量（JDK 17、SDK、Gradle home、Android home、TEMP/TMP 均在 F 盘）执行 `./gradlew.bat testDebugUnitTest assembleDebug --offline --no-daemon` 退出码 0；10 个测试套件共 **65 个用例，0 失败、0 错误**。`assembleDebug` 产物经 `aapt2`/`apksigner` 核验（见 §11）。
- **线上服务端尚未部署 Track 1 的同步与聊天接口**：2026-12-23 20:55（UTC+8，服务端返回 `server_time_utc: 2026-12-23T12:55:21.579Z`）实测 `GET http://119.91.31.134:8787/health` 返回 HTTP 200，`stage: "M3"`，`implemented` 仍为 16 个旧接口（`/v1/auth/register`、`/v1/auth/refresh`、`/v1/relations/*`、`/v1/presence/*`、`/v1/rtc/*`、`/v1/reminders` 等），**不包含 `/v2/auth/login`、`/v1/sync/*` 或 `/v1/chat-relay/*`**。因此**未做线上端到端联调，不声称线上接口已通**；客户端对线上未上线接口会如实展示 `404`/`405`/登录不可用提示，不伪造同步或聊天成功。
- **未做真机或模拟器（AVD）运行验证**：当前环境无连接真机、无可用 emulator/AVD。Compose UI 交互、桌面小组件实际添加/点击/折叠机型 Pin 弹窗行为、Keystore 真机硬件后端均只做了代码审查、二进制清单/资源核验与 JVM 纯逻辑单测，**需在真机上补充验收**。
- Track 1 服务端与桌面端代码位于独立工作树，本任务未修改 `relation-worker/`、`src-tauri/`、`src/` 任何文件。按只读核对 Track 1 工作树 `relation-worker/src/index.ts`、`sync.ts`、`sync-validation.ts`、`chat-relay.ts` 源码得到的接口细节已写入本文档对应小节。

## 2. 隐私边界（允许上云/内存转发 vs 禁止）

| 类别 | 允许（仅在对应功能开启/用户主动触发时） | 明确禁止 |
| --- | --- | --- |
| 身份与鉴权 | `account_id`、`device_name`（≤32 字符）、`password`（仅登录请求内存瞬态使用，成功立即从 UI state 清除）、`device_token`/`refresh_token`（仅 `Authorization: Bearer` 发送，本地 Keystore AES-GCM 加密存储） | 把密码、token 写入日志/崩溃正文/聊天消息；把 token 放进 URL query；内置 `APP_SECRET` 或调用 `/internal/*` 内部接口 |
| 待办同步 | `id, title, completed, created_at, completed_at, started_at, active_since, elapsed_ms, updated_at_ms, deleted`（+ 服务端生成 `server_seq`、`updated_by_device_id`）；游标与 `mobile_manifest.seq` | `daily_note`、`archives`、日记正文、文件保存路径、Markdown 导出、附件/图片 |
| 插件清单 | 清单条目的 `id, name, kind, route` 与外层 `seq`、`updated_at_ms`（客户端只读消费） |
| 路线 A 聊天 | 用户主动输入的单条 `text`（UTF-8 ≤8192 字节）经 TLS/内测 HTTP 到 `/v1/chat-relay/*` 做**纯内存转发**，`device_token` 鉴权 | 聊天正文写入 DataStore / SharedPreferences / 文件 / SQLite / 日志；离线留言漫游；跨设备聊天历史云同步；接入桌面 `8080` 本地模型端口；手机直接调 PC 专用 `POST /v1/chat-relay/poll` 或 `POST /v1/chat-relay/replies` |
| 本机安全 | `android:allowBackup="false"`、`android:fullBackupContent="false"`、默认 `usesCleartextTraffic="false"` + NSC、不监听任何本机端口 | `allowBackup=true`、局域网 HTTP 直连、自定义域名放宽到全网明文 |

## 3. 传输、端点安全策略与精确白名单

### 3.1 默认端点与明文风险提示

- **默认预填端点**：`http://119.91.31.134:8787`，设置页显示名称「**腾讯云官方同步（内测）**」。
- **风险原文提示**（设置页与同步卡显著展示，一字不差）：「**内测期暂为明文 HTTP，请勿在公共 Wi-Fi 传输敏感内容**」。
- 内测 `119.91.31.134:8787` 同时承载内测期账号 v2 登录（`/v2/auth/*`）、`/v1/auth/refresh` 与 `/v1/sync/*`、`/v1/chat-relay/*`，因此内测环境的 `password`、Bearer token 与聊天 text 在链路上是明文 HTTP——这是本期经 owner 批准的内测例外，UI 已明确告知用户。

### 3.2 `EndpointPolicy` 规则（`sync/EndpointPolicy.kt`）

- 拒绝空字符串以外的畸形 URL、非 http/https scheme、userinfo（`user:pass@`）、fragment（`#...`）；仅允许根路径 `/` 或空路径（含子路径如 `/api` 的自定义地址会被拒绝，避免拼接出 `/api/v1/sync/...` 错位路径）。
- **唯一允许的公网明文 HTTP**：host 精确等于 `119.91.31.134` **且** port 精确等于 `8787`（其余端口如 `:80`、`:8080` 一律拒绝）。
- 根路径 `http://119.91.31.134:8787` 或 `http://119.91.31.134:8787/` 归一化为 `http://119.91.31.134:8787`。
- **其它一切地址**（其它公网 IPv4/IPv6/域名、局域网 `192.168.*`/`10.*`、同 IP 其它端口）**必须 `https://`**。
- **回环例外**（仅 debug 构建 `BuildConfig.ALLOW_CLEARTEXT_LOOPBACK = true`）：`127.0.0.1`、`localhost`、`10.0.2.2`（AVD 宿主回环）允许 `http://`（MockWebServer 单测同样依赖该开关）；release 构建关闭。
- OkHttp `followRedirects(false)`、`followSslRedirects(false)`：**禁止自动跟随 301/302/307/308**，防止 `Authorization: Bearer` 被重定向泄漏到第三方主机；收到 3xx 统一报 `unexpected_redirect`（`retryable=false`）。

### 3.3 Network Security Config 与端口说明

- `main/res/xml/network_security_config.xml`：`base-config cleartextTrafficPermitted="false"`，唯一例外 `<domain includeSubdomains="false">119.91.31.134</domain>`。
- Android NSC 的 `<domain>` 语法**不支持写端口号**（写 `119.91.31.134:8787` 会导致规则失效），因此**系统层**按 IP 放行明文（NSC 限制），**应用层**由 `EndpointPolicy` + `HttpSyncApi`/`AuthApi`/`HttpChatRelayApi` 构造请求前强制校验端口必须为 `8787`（非 8787 直接抛 `IllegalArgumentException` 不发网络请求）。
- `debug/res/xml/network_security_config.xml` 额外放行回环地址（`127.0.0.1`、`localhost`、`10.0.2.2`），仅打包进 debug 变体。

## 4. 鉴权与令牌存储（账号 v2）

### 4.1 登录 `POST /v2/auth/login`

请求体**严格只有 3 个字段**（Track 1 `account-v2.ts` 对多余字段返回 `400 unknown_field`）：

```json
```json
{ "account_id": "<uuid 小写>", "device_name": "Maltese-<设备型号>", "password": "<密码>" }
```

- 客户端预检与归一化：`account_id` 必须匹配 UUID 正则，发送前经 `AuthValidator.normalizeAccountId` 做 `trim().lowercase()`；`device_name` 默认取 `AuthValidator.suggestedDeviceName(Build.MODEL)`（去控制字符后 `"Maltese-" + 型号`，型号为空时回退 `"Maltese-Android"`），trim 后非空且 ≤32 字符；密码长度 ≥12 字符且 UTF-8 ≤256 字节（与 `SyncLimits.PASSWORD_MIN_LENGTH=12` / `PASSWORD_MAX_UTF8_BYTES=256` 一致）。
- 成功响应 200：`{ ok, account_id, device_id, device_token, refresh_token, ... }`（解析 `account_id`/`device_id`/`device_token`/`refresh_token`）。
- 登录成功后：
  1. 立即把 `passwordDraft` 从 Compose UI 状态清空（密码框默认 `PasswordVisualTransformation` 掩码，可手动切换显示）；
  2. 通过 `TokenVault`（AES-256-GCM）加密 `{device_token, refresh_token, device_id, account_id}` 会话后写入 `SharedPreferences`（文件名 `maltese_auth_vault`，键 `sealed_session_v1`），明文 token 只驻留进程内存；
  3. 将数据命名空间从 `guest` 切到 `account_id.trim().lowercase()`，拉取该命名空间本地数据与 flags；若目标账号本地可见待办为 0 且 `guest` 命名空间存在未删除本地待办，弹出「是否把未登录时的本机待办并入当前账号」确认（`guestImportPromptCount`），由用户决定导入或保留在 guest 命名空间；
  4. 清除该账号 `needsLoginLocked` 与 `cooldownUntilMs`，触发首次 `snapshot` 同步并调度 WorkManager 周期同步。

### 4.2 刷新与撤销

- **刷新**：`POST /v1/auth/refresh`，请求体严格为 `{"refresh_token": "..."}`（`AuthRefreshRequest` 只含 `@SerialName("refresh_token")`；公共头带 `Accept: application/json`、`x-maltese-platform: android` 与版本头，**不携带已过期的 `device_token`**）。响应 `AuthRefreshResponse` 含必填 `device_token` 与可选 `refresh_token`——Track 1 `handleRefresh` 只发新 `device_token` 而**不轮换** `refresh_token`，客户端用 `fresh.refreshToken ?: session.refreshToken` 保留原 `refresh_token` 并原子更新 `TokenVault` 密文会话。
- **401 单飞 refresh**（`TodoRepository.refreshTokenSingleFlight`，协程 `refreshMutex.withLock` 单飞）：多个并发请求同时遇到 401 时只有一个协程进入 `Mutex` 调用 `/v1/auth/refresh`，排在后面的协程拿到锁后先检查 `tokenVault.currentDeviceToken() != failedToken`（已被前一个协程刷新过）则直接复用新 token 返回、绝不重复轮换；刷新成功后原请求用新 token **重试一次**。若 refresh 本身返回 **401/`unauthorized`** → `enterNeedsLoginLocked()`：`TokenVault.clear()` 清除本地密文、`needsLoginLocked = true` 持久化到 `sync_flags@<ns>`、UI 状态置 `SyncStatus.NeedsLogin`、`SyncScheduler.cancel` 取消后台 WorkManager 任务；若 refresh 遇到**网络抖动或 429 限流**（非 401）则返回 `null` 但**保留本地会话与 token 不清除**，429 同时按 `retry_after`（缺省 60s）写 `cooldownUntilMs` 冷却。聊天侧遇到 401 refresh 失败显示「登录已失效，请到「我的」重新登录」，未登录发送聊天显示「请先在「我的」登录后再聊天」。
- **登出**：设置页点击「退出登录」弹二次确认 → 调用 `DELETE /v1/devices/{device_id}`（Bearer 鉴权；2xx 或 404 `device_not_found` 都视为撤销成功；网络失败也继续完成本地登出并明确提示）→ `TokenVault.clear()` 清除 Keystore 密文与内存 token → 从 DataStore 删除当前账号命名空间全部 7 个键（`todos_json@ns`、`outbox_json@ns`、`cursor_todo_seq@ns`、`cursor_manifest_seq@ns`、`mobile_manifest_json@ns`、`last_sync_success_ms@ns`、`sync_flags@ns`）以及旧 MVP 未命名空间遗留 6 键、`active_account_id`、`active_sync_namespace` → 切回 `guest` 命名空间、取消该账号后台同步、清空聊天内存（`chatSessionStore.clearInMemory()`）。

### 4.3 Keystore AES-GCM 存储实现

- 密钥别名：`AndroidKeyStore` 中的 `maltese_token_vault_aes256_v1`（AES-256，GCM/NoPadding，128-bit tag，每次加密由 Keystore 生成随机 12 字节 IV，**绝不复用 IV**）。
- SharedPreferences 文件名 `maltese_auth_vault`（私有 `MODE_PRIVATE`），键 `sealed_session_v1` 只存字符串 **`v1.<base64url(无填充, iv + ciphertext+tag)>`**（`iv` 固定 12 字节，`TAG_BITS = 128`，`Base64.getUrlEncoder().withoutPadding()`）；明文是 `StoredSession(accountId, deviceId, deviceToken, refreshToken, savedAtMs)` 的 UTF-8 JSON。`TokenVaultCodec` 纯 JVM 可测，单测覆盖真 AES-256-GCM 往返、两次加密密文不同、篡改任意字节返回 `null` 而非明文；解密失败时返回 `null` 不抛异常崩溃，上层按未登录处理。
- 不使用 Android Keystore 硬件密钥不可导出性以外的自定义密码派生，也不把密钥硬编码在代码里。

## 5. 待办同步协议（`/v1/sync/*`）

### 5.1 接口与 DTO

统一请求头：

- `Authorization: Bearer <device_token>`（所有 `/v1/sync/*` 与 `/v1/chat-relay/*` 请求必填；无 token 在本地直接抛 `unauthorized` 不发网络请求）。
- `Content-Type: application/json; charset=utf-8`（POST/PUT）
- `x-maltese-platform: android`
- `x-maltese-app-version: 0.1.0-mvp`
- 请求超时（`HttpSyncApi.defaultClient()`）：连接 **8s**、读 **15s**、写 **15s**、整调用 **25s**（聊天 `HttpChatRelayApi` 收紧为连接 **6s**、读 **8s**、写 **8s**、整调用 **10s**）；响应体防御上限 64KB（`MAX_RESPONSE_BYTES`）。

客户端调用的路由（均落在 Track 1 `index.ts` `FROZEN_ENDPOINTS` 与 `syncRoute` 挂载范围内）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/v1/sync/snapshot?todo_seq={cursor}&manifest_seq={manifestSeq}` | 首次同步/全量重建快照：返回 `{ server_time_ms, todo_seq, next_seq, todo_has_more, reset_required, reset_reason, todos, mobile_manifest }` |
| `GET` | `/v1/sync/todos?since_seq={cursor}&limit=200` | 增量拉取：返回 `{ server_time_ms, items: [...], next_seq, has_more, reset_required, reset_reason }`（Track 1 同时兼容别名 `/v1/sync/pull`） |
| `POST` | `/v1/sync/todos/push` | 推送本地 outbox：body `{"ops":[{"op_id":"...","item":{...}}]}`，响应 `{ server_time_ms, todo_seq, results:[{op_id, status:"applied"|"stale", item}] }`（Track 1 同时兼容别名 `/v1/sync/push`） |
| `GET` | `/v1/sync/mobile-manifest` | 单独拉取手机插件清单（一般随 snapshot/todos 或独立入口刷新） |
| `PUT` | `/v1/sync/mobile-manifest` | 客户端本期**只读消费**桌面清单，不主动 PUT 覆盖桌面配置（方法在协议层保留） |
| `DELETE` | `/v1/sync/data` | 清除云端同步数据（OkHttp 无体 `.delete()`；Track 1 服务端不读请求体，返回 `{ ok:true, head_seq }`，推进 `tombstone_floor_seq` 并清空 `manifest_json`） |

**`TodoItem` 线上字段（`snake_case`）**：
`id`（String，≤96 字符）、`title`（String，非墓碑 1..500 字符且 UTF-8 ≤4000 字节）、`completed`（Boolean）、`created_at`（Long epoch ms）、`completed_at`（Long?）、`started_at`（Long?）、`active_since`（Long?）、`elapsed_ms`（Long）、`updated_at_ms`（Long epoch ms）、`deleted`（Boolean，墓碑）、`server_seq`（Long，服务端分配）、`updated_by_device_id`（String?，服务端审计）。
墓碑条目服务端强制 `title = ""` 下发；客户端把墓碑保存在本地 `allTodos`（用于 LWW 防复活），但 `visibleTodos` 过滤掉 `deleted == true` 的项，UI 与小组件绝不展示墓碑。

**`MobileManifest` / `MobileManifestEntry`**：
`mobile_manifest` 含 `seq: Long`、`updated_at_ms: Long`、`entries: List<MobileManifestEntry>`；单条 `MobileManifestEntry` 字段**只有 4 个**：`id: String`、`name: String`、`kind: String`、`route: String`（没有 `enabled`/`order` 字段；`SyncJson` 配置 `ignoreUnknownKeys = true` 忽略服务端可能多带的键）。
Track 1 服务端当前 `MOBILE_MANIFEST_ALLOWLIST` 白名单**只有 `todo`**（`{id:"todo", name:"待办", kind:"builtin", route:"todo"}`），因此正常联调时清单来自桌面端写入的 `todo` 项；客户端对空清单和其它 `route` 值均有安全处理（见 §9.3）。

### 5.2 游标语义（QA D1 / NEW-1 红线）

1. **唯一权威拉取游标是 `next_seq`**：
   - 分页拉取每翻一页，`cursorTodoSeq` 更新为响应 `next_seq`（若兼容极旧未返回 `next_seq` 的服务端且字段缺失为 null，回退本页最大 `server_seq`；**绝不使用顶层 `todo_seq` 推进分页游标**——顶层 `todo_seq` 只是全局最新序号快照，只用于日志诊断）。
   - **卡死保护**：若服务端返回 `has_more = true` 但 `next_seq` 相比请求游标没有前进（或返回空页且无新游标推进），判定 `cursor_stalled`，立即中止本轮同步并保留游标与 outbox 等下次重试，绝不死循环空转或跳到 `todo_seq` 丢数据。
2. **push 绝不推进拉取游标（NEW-1）**：push 响应里的 `todo_seq` / `item.server_seq` 只是写入确认，不能把本地 `cursorTodoSeq` 往前推（否则会跳过桌面端在 push 期间写入的其它变更）；本地刚 push 成功的条目由后续 pull 按 LWW（`updated_at_ms` 相等时 `server_seq` 大者胜，再按 `updated_by_device_id` 字典序确定性决胜）回流去重。
3. **顺序固定为 pull 在前、push 在后**：每轮同步先拉服务端增量/快照并合并进本地（LWW），再按合并后的 outbox 推送本地变更；每次「一页拉取提交 + 游标更新」或「一批 push 确认 + outbox 移除」都在**同一次 DataStore `edit` 事务**里原子落盘，进程中途被杀不会丢已确认的 outbox 或虚增游标。
4. **outbox 合并与上限**：本地新增/勾选/删除立即写 `allTodos` 与 `outbox`（`PushOp.op_id = UUID.randomUUID().toString()` 每次变更唯一；outbox 内同一 `item.id` 多次修改由 `SyncPlanner.coalesceOutbox` 按 `item.id` 折叠只保留最新一次写入，总量上限 `MAX_OUTBOX_ITEMS = 1000`，超出保留最新 1000 项）。
5. **首次同步保护**：未完成首次 snapshot 或游标未初始化前，不会拿本地 guest/缓存数据盲推覆盖云端；先 `snapshot` 合并，再推真实本地 outbox。

### 5.3 `reset_required` 与 `reset_reason` 三分支及防死循环

当拉取请求带非 0 游标 `since_seq`（或 snapshot `todo_seq`），服务端判断游标失效时返回 `reset_required = true`（`next_seq = 0`）：

| `reset_reason` | 服务端触发含义（Track 1 `sync.ts`） | Android 客户端行为 |
| --- | --- | --- |
| `retention_expired` | 游标早于服务端日志保留窗口（且云端仍有活数据） | 执行**全量重建** `rebuildFromServer`：以 `todo_seq=0`（游标归零）分页拉全量服务端快照，按 LWW 并入本地，**绝不丢弃本地 outbox 未推送变更**，重建完成后继续 push outbox；随后游标更新为最新 `next_seq`。 |
| `cursor_ahead` | 客户端游标大于服务端当前序号（例如服务端回滚/重建库） | 同 `retention_expired`：游标归零全量重拉 + 保留 outbox，绝不拿超前游标继续空拉。 |
| `cloud_cleared` | 云端被执行了「清除云端同步数据」（游标 `< tombstone_floor_seq` 且云端活行为 0） | **暂停自动 push 回填**！先把游标归零重拉服务端空底表 `serverMap`（游标推进到重拉后的 `endCursor`、`hasDoneInitialSnapshot = true`，所以后续 pull 不再重复触发 reset），设置 `allTodos = replayOutboxProjection(serverMap, savedOutbox)`（服务端底表上重放本地未确认 outbox 投影，本机未上传修改不丢）、`outbox` 保留、`cloudClearBaseline = serverMap`、`cloudClearConfirmRequired = true`，push 阶段检查到 `cloudClearConfirmRequired` 直接跳过不发 push。 |

- **单次同步 run 内 `reset_required` 全量重建最多执行 1 次**（`MAX_RESET_REBUILDS_PER_RUN = 1`）：重建后若再次返回 `reset_required`，立即中止本轮并报错，绝不无限 reset 循环。
- **`cloud_cleared` 用户确认横幅两个分支**（待办页提示原文「云端数据已被清空。已保留本机未同步的修改并暂停自动上传，请选择处理方式：」，按钮与 `SyncEngine.resolveCloudClear` 行为严格一致）：
  1. **「保持云端为空」**（`resolveCloudClear(keepCloudEmpty = true)`）：`allTodos = cloudClearBaseline`（即重拉到的服务端底表）、`outbox = emptyList()`、清空 `cloudClearBaseline` 与 `cloudClearConfirmRequired`——本机与空云端保持一致，**不向云端推送任何本地残留**。
  2. **「重新上传本机修改」**（`resolveCloudClear(keepCloudEmpty = false)`）：保留当前 `allTodos`（含本地修改投影）与原有非空 `outbox`，解除 `cloudClearConfirmRequired`；`TodoRepository.resolveCloudClearChoice(false)` 随即调用 `maybeSync(userInitiated = true)` 把保留的 outbox 推送回云端。
- 用户在「我的 → 清除云端同步数据」主动操作（二次确认弹窗内两个按钮）：
  - **「清空云端与本机」**（`deleteCloudData(alsoClearLocal = true)`）：先调 `DELETE /v1/sync/data` 成功（401 时先单飞 refresh 重试一次），成功后本机 `allTodos` 清空、`outbox` 清空、游标归零、`lastSyncAtMs` 置 null（`persist` 持久化）、manifest 清空、`cloudClearConfirmRequired = false`，页面提示「已清空云端与本机同步数据」。
  - **「仅清云端（保留本机）」**（`deleteCloudData(alsoClearLocal = false)`）：云端清空成功后保留本地 `allTodos`，并**立即为保留的非墓碑待办重建 `outbox`（`PushOp(op_id = UUID, item)` 按 id 折叠）**，同时置 `cloudClearConfirmRequired = true`、`cloudClearBaseline = emptyMap()`、游标归零——因此保留期间 `outbox` 被 `cloudClearConfirmRequired` 暂停保护、**不会自动回填**云端；随后用户在待办页横幅若点「重新上传本机修改」，`outbox` 非空可**真正把保留的本地待办推回空云端**；若改点「保持云端为空」，则按 `cloudClearBaseline`（空）清空本地 `allTodos` 并丢弃 `outbox`（两个分支均有单测 `explicitClearKeepLocalReuploadAndKeepEmptyBranchesWork` 覆盖）。页面提示「已清空云端数据；本机待办已保留并暂停自动上传，可在待办页选择是否重新上传」。

### 5.4 推送分包、校验与毒丸隔离（NEW-2 等）

- **服务端硬上限**：单请求体 `≤ 16KB`（16,384 字节，`LIMITS.requestBytes`），单批 `ops` 条数 `≤ 20`。
- **客户端分包预算**：`MAX_PUSH_BATCH_BYTES = 12_000` 字节（12KB 安全预算），**按真实 UTF-8 字节数**计算且包含 JSON 包装（`len("{\"ops\":[]}") = 11` 字节）和逗号；中文等多字节字符不会被按字符数误算导致超 16KB。贪心装包：追加某条 op 后若超过 12,000 字节或达到 20 条即另起一批；单条 op 自身超预算时独立成批。
- **Track 1 `sync-validation.ts` 的 push 严格校验与客户端对齐**：
  1. `op_id` 必须是 **UUID**（`UUID_PATTERN`）→ 本地生成一律 `UUID.randomUUID().toString()`。
  2. `item.id` 匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$` → 本地新建 `id = "android-" + UUID.randomUUID()`（44 字符，全合法字符）。
  3. `updated_at_ms` 为整数且 `≥ 1577836800000`（2020-01-01 UTC ms）→ 本地变更统一取 `System.currentTimeMillis()`。
  4. 非墓碑 `title` trim 后 1..500 code point、UTF-8 ≤4000 字节、无控制字符 `[\u0000-\u001f\u007f]` → `TodoMerge.validateTitle` 校验非空白、≤500 字符、不含换行/ISO 控制字符（500 code point 最大 UTF-8 也不超过 2000 字节，必然低于 4000 字节）。
  5. **墓碑（`deleted = true`）**：服务端跳过 `title` 校验并强制存 `""`；客户端 `SyncPlanner.isLocallyValidOp` 与 `HttpSyncApi.push` 本地预检同样**对 `deleted = true` 豁免非空标题检查**，保证即使墓碑标题为空字符串也不会在本地被误拒或误隔离。`HttpSyncApi.push` 还会在发网络前做整包字节数（>16KB 直接本地拒绝/由引擎先分包）与预检校验。
- **400 / 413 二分与毒丸隔离**：
  - 若一批 push 收到 **413 / `payload_too_large`** 或 **400 / `invalid_body` / `invalid_json`**（引擎条件含 `e.code == "payload_too_large" || e.code == "invalid_body" || e.code == "invalid_json"` 及 413/400 超限判定）：将该批 **二分**成两半递归重试；减半到**单条 op** 仍失败时，确认该条为「毒丸」数据——把它从 `outbox` 移入该命名空间持久化的隔离列表 `quarantined`（存于 `sync_flags@<ns>` 的 `quarantined` 字段），**不让一颗毒丸卡死整个 outbox**，其余正常 op 继续推送。此外 push 前本地 `SyncPlanner.isLocallyValidOp` 预检不合格的 op 也会直接隔离进 `quarantined` 不发服务端。
  - 设置页/待办页展示隔离条数（`quarantinedCount`）提示用户检查对应内容。
- **pull 分页与 run 上限**：单页 `limit ≤ 200`（`MAX_PULL_LIMIT`），单次同步 run 最多拉/推 `MAX_SYNC_PAGES = 20` 轮（防服务端异常死循环；未拉完的部分留给下一轮继续），全量重建最多 `MAX_REBUILD_PAGES = 50` 页。

### 5.5 冲突合并（LWW + 墓碑 + 时钟）

- 比较键依次为：`updated_at_ms`（大者胜）→ `server_seq`（大者胜）→ `(updated_by_device_id ?: "")` 字典序（保证两端确定性一致，完全相等不覆盖、不制造新 outbox op）。
- 远端条目并入本地时**不会写入 outbox**（只有用户在手机本地主动新增/勾选/删除才生成 `PushOp`），防止「pull 下来的远端变更又被 push 回去」的回声循环。
- 墓碑按同样 LWW 规则传播：若本地旧编辑 `updated_at_ms` 早于远端删除墓碑，删除生效；若本地在删除之后有新编辑（时间戳更新），本地新版本胜（正常 LWW 语义）。客户端本地保留墓碑不立即物理删除，配合服务端 90 天墓碑保留期防旧离线端复活已删待办。
- 时钟偏差：`server_time_ms` 与本地时间差 `> 5 分钟`（`CLOCK_SKEW_WARN_MS = 5 * 60 * 1000`）时在 `SyncStatus.Synced(clockSkewWarning = true)` / 状态卡给出时钟偏差提示，不擅自篡改条目 `updated_at_ms`。

## 6. 错误码、重试与调度退避参数（与代码一致）

### 6.1 统一错误解析（`HttpErrorSupport`）

支持解析两种错误信封：Track 1 嵌套信封 `{"error":{"code","message","retry_after","retry_after_seconds"}}` 与扁平 `{"code","message"}`；`Retry-After` 响应头（秒数）与 body 中的 `retry_after` / `retry_after_seconds` 都会被提取为 `retryAfterSeconds`（`retry_after_seconds` 优先识别）。所有错误映射到不可变的 `SyncApiException(code, message, httpStatus, kind, retryAfterSeconds, retryableOverride)`，`retryable` 由 `retryableOverride` 或错误类别给出。

| HTTP / `code`（`HttpErrorSupport` `when(code)` 实际分支） | `kind` | `retryable` | Android 处理与冷却（`TodoRepository.handleSyncFailure`） |
| --- | --- | --- | --- |
| 无网络 / `IOException` / `network_error` | `NETWORK` | `true` | 本地离线模式继续可用，按指数退避写 `cooldownUntilMs`，Worker 返回 `Result.retry()` 走 `EXPONENTIAL`（10s 起） |
| 3xx `unexpected_redirect` | `FORBIDDEN` | `false` | 客户端禁止跟随重定向抛出的本地异常；写 60s 冷却，提示配置地址异常 |
| `unauthorized` / HTTP 401（含 `else` 分支 401） | `UNAUTHORIZED` | `false` | 同步/拉取/推送/清单请求先做单飞 refresh 并重试一次（`refreshTokenSingleFlight` 成功后会清 `needsLoginLocked` 与 `cooldownUntilMs`）；refresh 也 401 → `enterNeedsLoginLocked()` 清 token、置 `needsLoginLocked`、取消 Worker |
| `invalid_password` / `invalid_recovery_code` | `LOGIN_FAILED` | `false` | 提示「账号 ID 或密码错误，请检查后重试」，不自动重试 |
| `forbidden` | `FORBIDDEN` | `false` | 提示端点/权限配置错误（HTTP 403），写 **10 分钟**冷却（手动同步仍可尝试） |
| `accounts_disabled` | `SYNC_DISABLED` | `false` | 提示「账号服务暂未开放」，写 **10 分钟**冷却 |
| `registration_disabled` | `FORBIDDEN` | `false` | 提示「当前未开放自助注册，请联系管理员开通账号」 |
| `sync_disabled` | `SYNC_DISABLED` | `false` | 提示「云端同步暂为维护关闭」，写 **`(retryAfterSeconds ?: 1800)` 秒**冷却（默认 1800s） |
| `chat_relay_disabled`（聊天） | `SYNC_DISABLED` | `false` | 聊天提示「聊天中继服务暂未开启」（服务端默认 `retry_after_seconds: 300`） |
| `rate_limited` / `ip_rate_limited` / `ip_auth_failed`（或 HTTP 429） | `RATE_LIMITED` | **`false`**（刻意不由 Worker `retry()` 盲目重试） | 由 `cooldownUntilMs` 按 **`(retryAfterSeconds ?: 60)` 秒**（默认 60s）冷却；冷却期内非手动同步在 `SyncEngine.runSync` 入口直接抛 `rate_limited` 短路不发网络请求，Worker 收到非重试信号返回 `Result.success()`；用户手动「立即同步」允许尝试一次 |
| `invalid_body` / `invalid_json` / `invalid_format` | `INVALID_ARGUMENT` | `false` | 提示「同步数据格式不合法」（LOGIN 场景提示密码 ≥12 字符）；push 命中二分条件时按 §5.4 二分隔离 |
| `method_not_allowed` | `INVALID_ARGUMENT` | `false` | 提示「同步接口方法不被允许（HTTP 405）」 |
| `payload_too_large` | `PAYLOAD_TOO_LARGE` | `false`（由引擎二分降载） | push 二分拆小批次，单条仍失败则隔离进 `quarantined`；聊天提示单条超 8KB |
| `not_found` / `device_not_found` | `NOT_FOUND` | `false` | 同步：提示「端点/权限配置错误：服务器尚未开通同步接口（HTTP 404）」，写 **10 分钟**冷却，**保留 outbox 不清空本地**；聊天 `/messages/:id` 会话轮询遇 404 视为该会话已被服务端内存淘汰/ack，移除跟踪不误报；`device_not_found` 提示目标设备不存在或已被撤销 |
| 其它未列出的 4xx `code`（如 `unknown_field`、`version_conflict`、`request_conflict`、`queue_full`） | 落入 `else`：`SERVICE_UNAVAILABLE` | `false` | `message` 为 `"请求失败（HTTP <code>）"`（保留 `httpStatus` 与 `code` 原值供上层判断：聊天模式协商靠 `httpStatus == 404/405`，队列满/限流文案在聊天 store 里按 `code == "queue_full"`/`"rate_limited"` 单独优化提示）；同步写 **60s** 冷却 |
| `pc_offline`（聊天） | `SERVICE_UNAVAILABLE` | `false` | `message` 固定原文「**电脑不在线，无法回复**」，聊天 UI 顶部横幅同步显示原文 |
| `database_unavailable` | `SERVICE_UNAVAILABLE` | `true` | 提示同步服务暂时不可用，按指数退避写冷却，Worker `retry()` |
| `internal_error` / `server_error` / `unavailable` | HTTP ≥500 为 `SERVER` 否则 `SERVICE_UNAVAILABLE` | HTTP 5xx 为 `true` 否则 `false` | 提示「同步服务暂时不可用」（带 `request_id` 时附括号），保留 outbox 退避 |
| `reset_required`（作为错误返回时） | `RESET_REQUIRED` | `false` | 提示服务端返回的 reset 原因或「同步基线需要重置」，写 60s 冷却 |
| `else` 兜底：HTTP 5xx 其它未列 code | `SERVER` | `true` | 保留 outbox，按指数退避冷却 |
| `else` 兜底：HTTP 401 其它未列 code | `UNAUTHORIZED` | `false` | 走 401 登录失效流程（先单飞 refresh） |
| `else` 兜底：其它 HTTP（如 409/422 未知 code） | `SERVICE_UNAVAILABLE` | `false` | 写 **60s** 冷却并展示 `"请求失败（HTTP <code>）"` |

> Track 1 设备限流参考（以只读核对的 Track 1 源码为准）：push 30 次/60s/设备；`snapshot`/`pull` 读接口合计 **60 次/60s/设备**（平均每设备每秒 1 次读！因此客户端分页拉取每页之间串行执行、不并发轰击，且用 `cooldownUntilMs` 遵守 429 的 `Retry-After`）。

### 6.2 触发时机、防抖、最小间隔与退避（`TodoRepository` + `TodoSyncWorker`）

- **WorkManager 周期任务（`work/TodoSyncWorker.kt`）**：唯一任务名 `SyncScheduler.UNIQUE_WORK_NAME = "maltese-todo-sync-periodic"`，周期 **30 分钟**（`INTERVAL_MINUTES = 30L`），约束 `NetworkType.CONNECTED`，`ExistingPeriodicWorkPolicy.UPDATE` 更新，`BackoffPolicy.EXPONENTIAL` 初始退避 **10 秒**。Worker `doWork()` 调 `ok = repo.syncNowAwait()`（内部 `awaitLoaded()` 等磁盘 DataStore 读盘完成再同步，杜绝 NEW-2 空内存覆盖），`ok == true` 返回 `Result.success()`，`ok == false`（即可重试的网络/5xx 失败）返回 `Result.retry()` 交给 WorkManager 指数退避；无论成功失败在 `finally` 里用最新仓库 state 调 `TodoWidgetProvider.publish(...)` 刷新小组件缓存并触发重绘。
  - `runOneSyncPass` 对「端点为空」「`needsLoginLocked`」「无 token」都直接更新 UI 并 `return true`（**0 网络请求，且让 Worker 返回 `Result.success()` 不进入无意义 retry 风暴**）；未登录时同步按钮/自动同步均不发请求。
  - 周期任务调度时机：`MalteseApplication.onCreate` 只调用 `TodoRepository.getInstance(this)` 触发异步 `loadFromDisk()`（**不在读盘前调 `ensureScheduled`**）；`loadFromDisk()` 完成后若 `endpoint.isNotBlank()` 才 `SyncScheduler.ensureScheduled`，登录成功和 `updateEndpoint` 保存非空地址后也会调度；`SyncScheduler.ensureScheduled` 内部再检查一次 `repo.isSyncConfigured()`；登出、`clearEndpoint`、`enterNeedsLoginLocked()` 调 `SyncScheduler.cancel(appContext)`。
- **触发源**：① 本地新增/勾选/删除后防抖自动同步；② App 回到前台（`ON_RESUME`）触发 `repository.onForeground()`（受最小间隔与冷却约束）；③ 用户手动点「立即同步」；④ WorkManager 周期触发；⑤ 小组件点按/刷新。
- **本地写防抖**：本地变更后 `AUTO_SYNC_DEBOUNCE_MS = 1_000` ms（1 秒）防抖合并连续操作，用协程 `Mutex` 串行化同步运行，运行期间来了新脏数据用 dirty 标记最多补跑 1 轮，绝不并发开两个 `performSync` 互相覆盖状态。
- **最小触发间隔**：自动同步最小间隔 `AUTO_SYNC_MIN_INTERVAL_MS = 5_000` ms（5 秒）；手动点同步防抖最小间隔 `MANUAL_MIN_INTERVAL_MS = 3_000` ms（3 秒）。
- **失败冷却与指数退避**（写进命名空间 `syncState.cooldownUntilMs` 并持久化）：
  `handleSyncFailure(e)` 写 `cooldownUntilMs` 的精确优先级（`e.retryAfterSeconds` 已由 `HttpErrorSupport` 从 `retry_after` / `retry_after_seconds` / `Retry-After` 头解析）：
  1. 429（`rate_limited`/`ip_rate_limited`/`ip_auth_failed` 或 `httpStatus == 429`）：`(retryAfterSeconds ?: 60)` 秒（服务端未给 `Retry-After` 时默认 **60 秒**）；
  2. `sync_disabled`：`(retryAfterSeconds ?: 1800)` 秒（默认 1800 秒）；
  3. `accounts_disabled` / `forbidden` / `not_found`：**10 分钟**；
  4. 其它 `e.retryable == true`（网络错误、5xx、`database_unavailable`）：`retryBackoffMs` 累加器初值 **30 秒**，每次失败执行翻倍并夹在 `[30s, 10min]` 后作为冷却毫秒数（即首次冷却 **60 秒** → 120s → 240s → …，上限 **10 分钟**），本轮同步成功后 `retryBackoffMs` 重置回 30 秒；
  5. 其余不可重试错误：**60 秒**。

  同时 `SyncEngine.runSync` 入口有冷却守卫：`if (!userInitiated && initial.cooldownUntilMs > nowMs)` 直接抛 `code = "rate_limited", httpStatus = 429, retryableOverride = false` 的异常（消息「同步冷却中，请 N 秒后重试」），在**发任何网络请求之前**进入仓库冷却分支，因此 Worker 不会反复重试，手动「立即同步」（`userInitiated = true`）则跳过该守卫允许单次主动尝试。

## 7. 账号隔离与本地持久化（DataStore）

- DataStore 文件：`maltese_todo_store`（Preferences DataStore）。
- 命名空间：未登录游客为 `guest`；登录后为 `account_id.trim().lowercase()`（UUID 字符串）。
- 每个命名空间独占 **7 个键**（`AccountScope.allKeysForNamespace(ns)`）：
  `todos_json@<ns>`、`outbox_json@<ns>`、`cursor_todo_seq@<ns>`、`cursor_manifest_seq@<ns>`、`mobile_manifest_json@<ns>`、`last_sync_success_ms@<ns>`、`sync_flags@<ns>`。
- `sync_flags@<ns>` 持久化 `NamespaceFlags`：`quarantined`（隔离毒丸 op）、`hasDoneInitialSnapshot`、`cloudClearConfirmRequired`、`cloudClearBaseline`、`cooldownUntilMs`、`needsLoginLocked`。
- **全局键**（不按账号隔离）：`active_account_id`、`active_sync_namespace`、`sync_endpoint`（端点地址字符串，`AccountScope.KEY_SYNC_ENDPOINT`）、`widget_guide_dismissed`（布尔，记录待办页「添加桌面小组件」引导卡是否已被用户关闭）。命名空间内 `sync_flags@<ns>` 还持久化 `needsLoginLocked`（布尔）、`cloudClearConfirmRequired`（布尔）与 `quarantined`（隔离 op 列表 JSON），账号切换/登出清理时一并删除（`AccountScope` 单测覆盖共 7 个键全部清除）。
- **切账号/登出清理**：`AccountScope.keysToClearOnTransition(previousNamespace)` 返回旧账号全部 7 键 + 旧 MVP 未加命名空间后缀的遗留 6 键 + `active_account_id` + `active_sync_namespace`（Set 去重），确保 A 账号的缓存/outbox/游标绝不串进 B 账号，也不会漏清 `sync_flags@ns`。
- **端点修改/清除（QA D10）**：调用 `updateEndpoint(raw)` 校验通过后若新地址与旧地址不同，重置 `cursorTodoSeq = 0`、`cursorManifestSeq = 0`、`manifest` 清空、`lastSyncAtMs = null`、`hasDoneInitialSnapshot = false`，并在 DataStore 事务里 `remove` 旧的 `last_sync_success_ms@<ns>` 键（避免 UI 显示旧服务端的「上次成功时间」）；清除端点时同样移除 `lastSyncAtMs`（UI 与 DataStore）并取消后台 WorkManager 任务。

## 8. 路线 A 基础聊天（`/v1/chat-relay/*`）与契约双模兼容

### 8.1 总体边界（路线 A 冻结结论）

- **纯内存转发、纯内存展示**：不做离线留言漫游、不做聊天历史云端同步、不跨进程重启恢复聊天记录。App 进程被杀、退出登录、切换账号（`onAccountChanged()`）都会清空聊天内存。
- **Android 侧零落库架构保证**：`chat/ChatSessionStore.kt` 不持有 `Context`、`File`、`SharedPreferences`、`DataStore` 引用，聊天气泡（`ChatBubble` 不加 `@Serializable`）只存在于 `MutableStateFlow<ChatUiState>` 内存流中；只有未发送的输入框草稿保留在当前 Compose 页面状态里（离线发送失败时保留草稿，不静默丢字）。
- **生命周期驱动轮询**：只在聊天 Tab 被选中且页面生命周期处于 `STARTED`（前台可见）时调用 `startPolling()`；切到其它 Tab 或 App 退到后台立即 `stopPolling()`。
- **限频与打字机**：串行轮询（`await` 上一次响应完成后 `delay(1000)`，请求永不重叠，且 401 仅做一次单飞 refresh 重试）；电脑回复到达后进入本地打字机，按 **Unicode code point** 每 28ms 推进 2 个 code point（绝不拆坏 emoji 的 surrogate pair），后续轮询合并消息按气泡 id 去重且**保留已揭示进度，绝不每秒重播打字机**。
- **PC 离线文案（原文固定）**：「**电脑不在线，无法回复**」（`ChatLogic.PC_OFFLINE_MESSAGE`）。当 `pc_online == false` 或服务端返回 `code == "pc_offline"` 或 `status == "pc_offline"` 时显示；不伪造电脑回复、不假装消息已送达电脑。
- **安全红线**：只用 `device_token` Bearer 鉴权；绝不内置 `APP_SECRET`；绝不调 `/internal/*` 内部回调接口。

### 8.2 契约现状与双模自动兼容（重要：协调者冻结契约 vs Track 1 实际代码）

核对 Track 1 工作树只读源码发现，Track 1 在 `relation-worker/src/index.ts`（第 351–355 行挂载 `/v1/chat-relay/*` → `chatRelayRoute`，第 203–207 行 `FROZEN_ENDPOINTS`）及 `chat-relay.ts` 中**实际实现并挂载的是 `/messages` 会话模型**，而不是协调者早先转述冻结的 `/send` + `GET /poll` 模型：

| 对比项 | 模式 1：`FrozenSendPoll`（协调者冻结消息契约） | 模式 2：`SessionMessages`（Track 1 `chat-relay.ts` 实际挂载实现） |
| --- | --- | --- |
| 手机发消息 | `POST /v1/chat-relay/send` body `{ "text": "...", "client_msg_id": "<uuid>" }` → 200 `{ ok, id, pc_online }` | `POST /v1/chat-relay/messages` body **严格仅** `{ "text": "...", "request_id": "<uuid>" }`（多带 `client_msg_id` 会 400 `unknown_field`）→ 200 `{ ok, request_id, status, pc_online, reply_text, expires_at_ms, ... }` |
| 手机查回复 | `GET /v1/chat-relay/poll?since_id=<id>` → 200 `{ pc_online, server_time_ms, messages:[{id, role, text, created_at_ms, done}] }` | `GET /v1/chat-relay/messages/{request_id}`（`:request_id` 必须是 UUID，且必须带发送该消息时的同一 `device_token`）→ 200 `{ ok, request_id, status, pc_online, reply_text, expires_at_ms, reply_expires_at_ms, ... }` |
| `status` 取值 | 消息列表 `role: user/assistant` + `done` | `pending`（待电脑拉取）、`processing`（电脑处理中）、`replied`（已回复，`reply_text` 有值）、`pc_offline`（`!pcOnline` 且未回复未超时）、`timeout`（创建 60s 后仍未回复） |
| 立即释放服务端内存 | 服务端按 `since_id` 增量返回（模型自行按窗口裁剪） | 手机收到 `status == "replied"` 展示后立即 `POST /v1/chat-relay/messages/{request_id}/ack`（body `{}`），服务端立刻从内存 Map 删除会话与回复正文并返回 `{ok:true, deleted:true, request_id}`；超时/淘汰残留也会 best-effort `ack` |
| `POST /v1/chat-relay/poll` 与 `POST /v1/chat-relay/replies` | 不使用（只用 `GET /poll`） | **电脑端专用，Android 绝不调用！** 手机调 `POST /poll` 会把 `lastPcPollAtMs` 刷成当前时间（让手机冒充电脑在线）并抢走发给电脑的用户消息队列（置为 `processing`） |

**Android 的兼容策略（`ChatSessionStore` 自动协商，无需用户配置）**：
1. 初始使用 `FrozenSendPoll`（若协调者后续部署了冻结 `/send` + `GET /poll` 版本，直接按冻结契约工作，支持 `since_id` 增量拉取与 `pc_online` 每秒心跳刷新）。
2. 当 `/send` 返回 HTTP **404/405**（例如 Track 1 返回 `{"error":{"code":"not_found","message":"未知聊天中继路由"}}`），或前台 `GET /v1/chat-relay/poll` 返回 HTTP **404/405**（Track 1 对 `GET /poll` 返回 `405 method_not_allowed` 且 `Allow: POST`）时，自动切换为 `SessionMessages` 模式，并重发/接管当前会话：
   - 若由 `/send` 404 触发切换：在当前这一次 `send` 内立即用 `POST /v1/chat-relay/messages`（`request_id = clientMsgId` 本身就是合法 UUID）重发同一条消息，用户无感；
   - 发送结果按 §8.1 与 §8.3 更新 UI；
   - 之后 1s 轮询改为对 `pendingSessions`（未完成会话）轮询 `GET /v1/chat-relay/messages/{request_id}`：**绝不调用 `POST /poll`**。为防多条未完成消息并发打满 Track 1 `chat:read:dev` 读限流（180 次/60s/设备），每次 1s tick 最多**顺序查询 2 个未完成会话**（round-robin 轮转游标保证公平；只有 1 条未完成时就是标准每 1s 轮询一次，60 次/分远低于 180 次/分上限）。
   - 会话内嵌 `expires_at_ms`（Track 1 服务端 TTL：用户正文驻留 **≤60 秒**，超时后清空正文，状态壳再留 60 秒后彻底删除；回复正文产生后 ≤60 秒供拉取，产生回复时用户原文立即清空为 `""`）。客户端在本地时钟超过 `expires_at_ms` 后不再等待，移除本地跟踪并 best-effort `ack` 清理服务端残留；收到单会话 404 视为自然淘汰，不误报「接口未上线」。
   - `SessionMessages` 空闲（无未完成会话）时不向服务器发无意义假消息探活，`pcOnline` 保持最近一次服务端返回值；若 `pcOnline` 从未知或显示离线，用户主动点击发送仍会真实请求一次由服务端实时判定（离线则立即提示「电脑不在线，无法回复」）。
3. 若两种模式的核心接口都返回 404（例如当前线上 M3 服务端根本没部署聊天中继），UI 如实提示「当前服务端未开通聊天中继接口（404/405）」。

### 8.3 聊天离线/失败提示细则

- `FrozenSendPoll` 模式已知 `pcOnline == false`（1s 轮询实时保持新鲜）：点发送直接给出「电脑不在线，无法回复」，不伪造气泡，输入框草稿保留。
- `FrozenSendPoll` `POST /send` 返回 200 `pc_online=false` 或非 `ok`、或 HTTP 409/503 `code="pc_offline"`：显示「电脑不在线，无法回复」，草稿保留。
- `SessionMessages` 模式 `POST /messages` 返回 `status == "pc_offline"` 或 `pc_online == false`：立即显示「电脑不在线，无法回复」，同时把该 `request_id` 放入短期跟踪直到服务端 60s TTL（若电脑恰在这几十秒内上线并回复，仍能收到回复；过期后自动清理，不做跨会话离线留言漫游）。
- 队列满 / 限流：Track 1 对未回复队列上限 20 返回 **429 `code="queue_full"`**（`retry_after_seconds: 5`），对设备发消息限流 **30 次/60s** 返回 `429 rate_limited`：UI 显示「发送太频繁，请稍后再试」或服务端 message，不自动重发；`chat_relay_disabled`（503）显示「聊天中继服务暂未开启」；413 显示「消息过长，超过 8KB 上限」。

## 9. 小组件、Pin 流程与 UI 页面契约

### 9.1 桌面小组件（`TodoWidgetProvider` + RemoteViews）

- **Manifest（二进制 APK 已用 `aapt2 dump xmltree` 核实）**：`.widget.TodoWidgetProvider` `android:exported="true"`、`android:label="@string/widget_label"`、`<action android:name="android.appwidget.action.APPWIDGET_UPDATE" />` intent-filter、`meta-data android.appwidget.provider="@xml/todo_widget_info"`。
- **`res/xml/todo_widget_info.xml`**：`minWidth=250dp`、`minHeight=110dp`、`targetCellWidth=4`、`targetCellHeight=2`（Android 12+ 尺寸提示）、`resizeMode="horizontal|vertical"`、`widgetCategory="home_screen"`、`updatePeriodMillis=1800000`（30 分钟系统兜底刷新，配合主动刷新）、`initialLayout="@layout/widget_todo"`、`previewImage="@drawable/widget_preview"`（位于 `drawable-nodpi/widget_preview.png`，640×320，与真实布局一致：duo 小狗头像 + 标题 + 浅绿计数胶囊 + 加号 + 5 行待办 + 同步状态与「还有 N 条」，无文字重叠）。
- **布局 `widget_todo.xml` 元素**：
  - 头部：`ic_widget_dog`（由 `assets/pets/avatars/duo.png` 原样拷贝，14830 字节）+ 标题「Maltese 待办」+ 浅绿胶囊计数「待完成 N 条」（全部完成时显示「全部完成」，纯本地未登录显示「仅保存在本机」状态）+ 右侧「＋」新增按钮。
  - 中部：固定 **5 行静态插槽** `widget_row_0` … `widget_row_4`（前 5 条未完成待办：未完成优先、再按创建/更新顺序排列；不依赖 ListView/RemoteViewsService 远程集合，避免厂商 ROM 远程集合加载超时空白）。
  - 底部：状态文本（同步状态/「已同步 HH:mm」/离线提示）+ 超出 5 条时显示「还有 N 条」（点击进待办 Tab 并聚焦列表）；空态显示 `widget_empty`（「暂无待办，点这里新建」，点击直接聚焦新增输入框）。
- **行数与高度自适应**：布局 `widget_todo.xml` 提供 `widget_row_0` … `widget_row_4` 共 5 行静态容器，但 `TodoWidgetProvider` 按 `manager.getAppWidgetOptions(id)[OPTION_APPWIDGET_MAX_HEIGHT]` 调 `WidgetSlotModel.visibleRowCountForHeightDp(heightDp)` 计算当前高度下可见行数（默认/未知高度上限 `MAX_SLOTS = 5`），`WidgetSlotModel.planFor(cache, visibleRowCount)` 决定显示/隐藏各行与底部「还有 N 条」状态，拉小高度时不挤压文字。
- **缓存与刷新来源（静态插槽，不用远程集合）**：小组件不直接读 DataStore，而是每次 `TodoRepository.refreshUi(...)` 末尾调用 `publishWidget()` → `TodoWidgetProvider.publish(visibleTodos = TodoMerge.visibleTodos(allTodos.values), status, lastSyncAtMs)`：`publish` 过滤出 `!it.deleted && !it.completed` 的活跃未完成待办，把前 `MAX_CACHED_ITEMS = 20` 条 `{id, title, completed}`、未完成总数 `activeCount`、状态文案 `WidgetSlotModel.statusText(status, lastSyncAtMs)` 和 `lastSuccessAtMs` 组成 `WidgetCache` JSON 写入小组件专用 SharedPreferences（`writeCache`），随后 `writeCache` **立即调用 `updateAll(context)`** 遍历所有 `appWidgetIds` 用 `AppWidgetManager.updateAppWidget(id, buildRemoteViews(...))` 重绘（没有 ListView/RemoteViewsService，因此也不使用 `notifyAppWidgetViewDataChanged`）。WorkManager `TodoSyncWorker` 的 `finally` 也会额外调用一次 `TodoWidgetProvider.publish` 保证同步后小组件最新。点击全部通过带 extras 深链的 `Intent` 打开 `MainActivity` 处理，不在 PendingIntent 中携带聊天内容。
- **点击目标与 `requestCode` 独立性（防 PendingIntent 串扰覆盖）**：
  - 所有 PendingIntent 均 `FLAG_UPDATE_CURRENT or FLAG_IMMUTABLE`（依靠 `appWidgetId * 16 + purpose` 独立 `requestCode` 隔离，配合 `FLAG_UPDATE_CURRENT` 不串改其它目标），底层 Activity `Intent` 带 `FLAG_ACTIVITY_NEW_TASK or FLAG_ACTIVITY_CLEAR_TOP`。
  - 纯函数 `WidgetSlotModel.requestCodeFor(appWidgetId, purpose) = appWidgetId * 16 + purpose`：
    - `PURPOSE_ROOT = 0`（点击卡片空白/头部 → 打开待办 Tab）
    - `PURPOSE_ADD = 1`（「＋」或空态 → 打开待办 Tab 并发出 `EXTRA_FOCUS_ADD` 信号聚焦输入框弹键盘）
    - `PURPOSE_ROW_BASE = 2`，行插槽 `0..4` 对应 `purpose = 2..6`（点击第 `i` 行携带 `EXTRA_TODO_ID = <todoId>` 深链定位/高亮该待办）
    - `PURPOSE_MORE = 7`（「还有 N 条」→ 打开待办 Tab 完整列表）
  - 每个小组件实例独占 `appWidgetId * 16 + (0..7)` 共 8 个码段，不同小组件实例、不同行/按钮之间的 requestCode 绝不碰撞（单测已验证 100 个 widgetId × 8 purpose 共 800 个码两两唯一）。
- **深链 Intent extras（`WidgetSlotModel` 常量）**：`EXTRA_OPEN_TAB = "com.maltese.pet.extra.OPEN_TAB"`（`"todo"`/`"chat"`/`"plugins"`/`"settings"`）、`EXTRA_TODO_ID = "com.maltese.pet.extra.TODO_ID"`、`EXTRA_FOCUS_ADD = "com.maltese.pet.extra.FOCUS_ADD"`、`EXTRA_WIDGET_ID = "com.maltese.pet.extra.WIDGET_ID"`。
  - `MainActivity` `launchMode="singleTop"`，重写 `onNewIntent` 把新 Intent 推入 `MutableStateFlow<Intent?>`；Compose `MalteseApp` 收集该 Flow 与冷启动 `intent`，统一处理切 Tab、聚焦新增输入框、滚动并高亮目标 `todoId` 行，处理后消费掉事件防止旋转屏幕重复触发。
  - 小组件 PendingIntent 返回包名与 `component` 显式指向 `MainActivity`，减少跨应用解析风险。

### 9.2 「添加桌面小组件」按钮与诚实判定（Pin 前后差集）

- **双入口**：「待办」页顶部 `WidgetPromoCard`（可关闭本次提示）与「我的/设置」页顶部 `WidgetSettingsCard` 均有主按钮「**添加桌面小组件**」；设置卡同时显示当前桌面已添加的本应用小组件实例数（`AppWidgetManager.getAppWidgetIds(ComponentName)` 计数）。
- **系统 Pin API 支持度**：通过 `AppWidgetManager.isRequestPinAppWidgetSupported()` 检测（API 26+）。
  - 不支持 `requestPinAppWidget` 的机型/桌面（返回 false 或 API <26）：不静默失败、不假装成功，弹出「手动添加小组件」图文教程弹窗，并给出提示文案：「手动添加：长按桌面空白处 → 小组件/小工具 → 找到「Maltese 待办」→ 拖到桌面」（完整教程 `MANUAL_GUIDE_FULL` 分步骤说明 4×2 尺寸与放置位置）。
  - 支持 Pin：调用 `requestPinAppWidget(providerComponent, extras, callbackPendingIntent)` 记录系统弹窗是否被接受（返回 boolean）与 Pin 前已存在的 `beforeIds` 集合。
- **Pin 差集判定（`WidgetSlotModel.evaluatePinOutcome`，纯函数可单测）**：
  - 第 **3 秒**做第一次复检（`AppWidgetManager.getAppWidgetIds(...)` 得 `afterIds`）：
    - 若 `afterIds - beforeIds` 非空（`PinEvaluation.Added(newIds)`）→ **确认已添加成功**（Toast/状态提示「已添加到桌面」）；
    - 若 `requestAccepted != true`（系统拒绝或抛异常）→ `RequestNotAccepted`，弹出/引导手动添加教程；
    - 若用户还没点系统确认框的「添加」（`PendingUserConfirmation`）→ 明确提示「请在系统弹窗中确认添加；若未弹出可手动添加」，**不谎报成功**，并在 **再 7 秒后（即发起后 10 秒）**做最终复检（`finalCheck = true`）。
  - 第 **10 秒**最终复检：若仍未发现新增实例且 `requestAccepted == true` → `NotAddedAfterCheck`，提示用户「未检测到小组件添加成功，可尝试手动添加」并给出手动教程。只有真正检测到实例差集才报成功。
  - 同时兼容带回调 `PendingIntent` 的桌面在回调里返回 `EXTRA_APPWIDGET_ID`：回调收到时同样核对 `appWidgetIds` 差集，逻辑统一收敛到 `evaluatePinOutcome`。

### 9.3 其余 Tab 与页面契约

- **四 Tab 骨架**：`待办`（`MainTab.Todo`）、`聊天`（`MainTab.Chat`）、`插件`（`MainTab.Plugins`）、`我的`（`MainTab.Settings`）；纯 Kotlin `fromWidgetTab(String?)` 映射小组件 `EXTRA_OPEN_TAB` 深链，未知值回退 `Todo`。
- **待办 `TodoScreen`**：
  - 新增（本地立即落盘并防抖同步）、勾选完成/取消完成（`toggleLocal` 更新 `completed`/`completedAt`/`updatedAtMs` 并进 outbox）、**每行 `Icons.Default.Delete` 删除按钮**调用 `repository.deleteTodo(id)` → `TodoMerge.tombstoneLocal` 生成 `deleted=true, updatedAtMs=now` 墓碑并加入 outbox 推送服务端（打通墓碑同步链路，删除在列表立即隐藏且不会被下一轮 pull 复活）。
  - 同步状态卡展示：未配置端点 / 未登录需登录（`NeedsLogin`，带「去登录」跳转「我的」）/ 未同步 / 同步中 / 已同步 HH:mm（含 `clockSkewWarning` 提示）/ 同步失败（含原因与 `cooldownUntilMs` 冷却秒数 + 「立即重试」按钮）/ 离线提示（保留本地待办可用）。
  - `cloudClearConfirmRequired` 双按钮横幅（§5.3）、游客数据并入确认（`guestImportPromptCount > 0` 时显示原文「本机未登录时有 N 条匿名待办，是否合并并上传到当前账号？」，按钮「**合并上传**」（`confirmGuestImport(true)`：把 guest 命名空间非墓碑待办以 `updatedAtMs = max(原值, now)` 并入当前账号并生成 outbox 上传）/「**不合并**」）、隔离提示（`quarantinedCount > 0` 时显示原文「有 N 条同步项因过大或格式异常已隔离，不影响其它待办正常同步」）、小组件推广卡。
- **插件 `PluginsScreen`（真实 `manifestEntries`，零假开关）**：
  - 数据源完全来自同步状态 `uiState.manifestEntries`（服务端 `mobile_manifest.entries`，持久化于 `mobile_manifest_json@<ns>`），**已彻底删除 T-45 的 3 个本地假开关（video-automation / relation / orca-monitor）**；`MobileManifestEntry` 本身只有 `id/name/kind/route` 四个字段，页面不渲染任何编造的本地开关或 `enabled`/`order`。
  - 顶部标题「移动端能力清单」、说明「显示桌面端同步到手机的插件清单（/v1/sync/mobile-manifest）。」以及右上角「**刷新清单**」按钮（`refreshing` 时显示「刷新中…」并禁用）；空态卡片内另有「**立即刷新**」按钮（`refreshing` 时「正在刷新…」，未登录禁用）和「**打开内置待办**」按钮。刷新统一走 `triggerRefresh()` → `repository.refreshManifest(done)`（`GET /v1/sync/mobile-manifest`，带 401 单飞 refresh 重试一次，更新 `manifest` 与 `cursorManifestSeq`），完成 Toast 成功为「已刷新插件清单」，失败为「刷新未完成：请确认已登录、网络正常且服务端已开通同步接口」。
  - **空态（`manifestEntries.isEmpty()`）**：展示 `ic_widget_dog` 双狗头像；未登录时标题「登录并同步后展示手机插件」并提示先到「我的」登录同一账号，已登录时标题「**桌面还没有启用的手机插件**」并说明云端清单为空可在桌面勾选后点「立即刷新」；两种空态都提供「打开内置待办」入口。
  - **非空列表**：按清单返回顺序渲染 `items(manifestEntries, key = { it.id + ":" + it.route })`；标题 `entry.name`，副标题 `MobilePlugins.entrySubtitle(kind, route)`（`kind="builtin"` 显示「内置能力」、`"plugin"` 显示「桌面插件」、其它原样；`route` 为 todo 时显示「手机端可用 · 点击打开待办」，否则显示「route: `<route>`（该路由仅桌面端提供页面）」）。
  - **点击路由**（`MalteseApp` 中 `onOpenRoute`）：`MobilePlugins.resolveRouteTarget` 对 `route.trim().equals("todo", ignoreCase = true)` 返回 `TodoTab`——点击该行（右侧「进入 ›」）切换 `selectedTab = MainTab.Todo`，行内额外显示「本机待完成 N 条」（`N = uiState.todos.count { !it.completed }` 真实未完成计数）；其它 `route`（右侧「›」）点击弹 Toast **原文**「路由「`<route>`」的页面仅桌面端提供，手机端不支持打开」，**不闪退、不打开 WebView 执行插件代码**。
  - 底部固定隐私说明：「**隐私说明：插件清单只包含 id / 名称 / 类型 / 路由，不同步插件 HTML、命令、设置或凭据。」

- **设置 `SettingsScreen`**：
  - 顶部小组件卡（§9.2）；同步端点卡显示「腾讯云官方同步（内测）」、当前地址、明文风险提示原文；高级设置展开可自定义 HTTPS 地址（保存前经 `EndpointPolicy` 校验）、「恢复默认（腾讯云官方内测）」与「清除端点」（清除端点后取消后台同步并重置游标/时间）。
  - 登录区：UUID `account_id` 输入框、`password` 密码框（默认掩码、可切换明文查看）、`device_name`（默认 `AuthValidator.suggestedDeviceName(Build.MODEL)` = `"Maltese-<型号>"`）输入框；未登录显示登录按钮，已登录显示账号 UUID 短标识、设备名、「立即同步」、「清除云端同步数据」（二次确认弹窗两个选项：「清空云端与本机」`deleteCloudData(true)` / 「仅清云端（保留本机）」`deleteCloudData(false)`）与「退出登录」（二次确认弹窗）。
  - 底部展示版本（`BuildConfig.VERSION_NAME`）与隐私说明（离线优先、最小化上云字段、令牌 Keystore 加密、聊天纯内存）。

## 10. 图标与资源生成（只改 `android/` 内产物）

- 启动器图标源：`src-tauri/icons/icon.png`（512×512 圆角白卡双狗图，只读取不修改）。
  - 各密度 `mipmap-mdpi`（48）/`hdpi`（72）/`xhdpi`（96）/`xxhdpi`（144）/`xxxhdpi`（192）的 `ic_launcher.png` 与 `ic_launcher_round.png`（白底，完整保留白卡双狗不裁切狗身）。
  - Android 8+ adaptive icon：`mipmap-anydpi-v26/ic_launcher.xml`（与 `ic_launcher_round.xml`）`<background android:drawable="@color/ic_launcher_background"/>`（白色 `#FFFFFF`）+ `<foreground android:drawable="@mipmap/ic_launcher_foreground"/>`；前景 PNG 在各 `mipmap-*dpi/ic_launcher_foreground.png` 生成 432×432 基准（按比例缩放各密度），原图标缩放到约 66% 居中放在透明画布中央，保证双狗完全落在 66dp 安全圆内不被圆形遮罩裁切。
- 小组件图标源：`assets/pets/avatars/duo.png`（只读取不修改）→ `res/drawable-nodpi/ic_widget_dog.png`（与源文件字节一致，由 PNG 解码无损展示）。
- 小组件预览图：`res/drawable-nodpi/widget_preview.png`（640×320），用 `android/scripts/build-widget-preview.py`（Pillow）按真实 RemoteViews 布局绘制静态预览。
- 生成脚本放在 `android/scripts/build-icons.mjs` 与 `android/scripts/build-widget-preview.py`（纯构建辅助脚本，不改仓库根 `scripts/`）；旧占位矢量 `drawable/ic_launcher.xml`、早期 `ic_widget_logo.png` 与旧路径 `drawable/widget_preview.png` 已删除且源码无引用残留。

## 11. JVM 单测覆盖矩阵与 APK 交付核验

### 11.1 JVM 单测（无 Robolectric，全部纯 JVM + MockWebServer + kotlinx-coroutines-test）

执行 `./gradlew.bat testDebugUnitTest --offline --no-daemon`：**10 个套件、65 个用例、0 失败、0 错误**。

| 测试类 | 用例数 | 覆盖重点 |
| --- | --- | --- |
| `sync/EndpointPolicyTest` | 5 | 端点协议与地址校验基础正反例（https、userinfo、query、路径） |
| `sync/EndpointAndHttpErrorTest` | 9 | 精确白名单 `119.91.31.134:8787` 正反例（同 IP 其它端口拒绝、子路径拒绝、根路径 `/` 归一化合法）、D13 本地无 token/超限构造期拒绝、MockWebServer 真实 HTTP 429/302/413/本地 16KB 预检、`Retry-After`/`retry_after_seconds` 解析、D2 错误码映射、`HttpChatRelayApi` Frozen 路由断言 |
| `sync/HttpSyncApiTest` | 9 | snapshot/pull/push/manifest/DELETE 序列化路径、snake_case 字段名、Bearer 与平台/版本请求头、401/429 错误传播 |
| `sync/SyncProtocolSerializationTest` | 6 | `TodoItem`/`PushOp`/`Snapshot`/`Pull`/`Push` DTO 序列化与忽略未知字段兼容 |
| `sync/TodoMergeTest` | 7 | LWW 三键决胜、墓碑不复活、outbox 折叠与本地标题校验 |
| `sync/SyncEngineTest` | 9 | **NEW-1** push 不推进游标；**QA D1** snapshot `todo_seq=500/next_seq=200` 只用 `next_seq` 与 `cursor_stalled` 卡死中止；**D3** pull/snapshot `retention_expired`/`cursor_ahead` reset 全量重建且保留 outbox 并推送；`cloud_cleared` 两个用户确认分支与防回填；**新增 `explicitClearKeepLocalReuploadAndKeepEmptyBranchesWork`**（「仅清云端保留本机」后选「保持云端为空」0 上传，选「重新上传本机修改」把保留的 2 条 outbox 真实 push 上传）；12,000 字节 UTF-8 中文分包（含 JSON 包装）不突破 16KB；400/413 二分与毒丸单条隔离其余继续成功；单次 run reset 次数上限 |
| `auth/TokenVaultCodecTest` | 4 | 真 AES-256-GCM 加解密往返、随机 IV 每次密文不同、密文/IV 篡改返回 null、空输入处理 |
| `data/AccountScopeAndPluginRouteTest` | 4 | 命名空间格式与 7 键隔离/切换清理集合（含 `sync_flags` 与遗留键）、插件 `route` 路由安全映射与未知 route 兜底、`SyncText` D8 文案（`retry_after` 秒数与状态展示） |
| `widget/WidgetSlotModelTest` | 4 | 5 槽截取与「还有 N 条」计数/空态模型、`requestCodeFor` 多实例多 purpose 唯一性、`evaluatePinOutcome` 与 `WidgetPinHelper.addedInstanceIds` 差集四分支（Added / RequestNotAccepted / PendingUserConfirmation / NotAddedAfterCheck）、deep-link `EXTRA_OPEN_TAB`/`fromWidgetTab` 映射 |
| `chat/ChatLogicAndSessionTest` | 8 | code point 截断不拆 emoji surrogate pair、按 id 合并保留打字进度不回退与本地回显去重、PC 离线原文「电脑不在线，无法回复」映射与 `clearInMemory`、`ChatSessionStore` 1s 轮询启停与打字机虚拟时间测试；`SessionMessages` 纯 reducer（replied 去重与 pc_offline）、`/send` 404 自动切换 `/messages` 并轮询 `GET /messages/:id` 拿到回复后自动 `ack` 且不再调 `POST /poll` 也不重复拉已完成会话、MockWebServer 验证 `POST /v1/chat-relay/messages` 请求体严格只有 `text`+`request_id` 两键与路径/请求头、墓碑空标题本地预检豁免而非墓碑空标题仍拦截 |

### 11.2 交付 APK 核验结果

- 仓库构建产物：`android/app/build/outputs/apk/debug/app-debug.apk`
- 交付副本（在 F 盘临时交付目录下，文档中以占位符表示根路径 `<F盘临时目录>`）：`<F盘临时目录>/maltese-dev-t70-app-20261223/artifacts/maltese-android-0.2.0-t70-debug.apk`
  - 大小：**11,574,414 字节**（与仓库内 `app-debug.apk` 逐字节一致）
  - SHA-256：**`4f2c8485b86e85b4b5fb3d5e99ab40bf3e28444b41df4d2f04d16aa4da8a0a36`**
- `aapt2 dump badging`：
  - `package: name='com.maltese.pet' versionCode='1' versionName='0.1.0-mvp'`
  - `sdkVersion:'26'`、`targetSdkVersion:'34'`、`compileSdkVersion='34'`
  - `application-label:'Maltese'`、`launchable-activity: name='com.maltese.pet.MainActivity' label='Maltese'`
  - `application-icon-640:'res/mipmap-anydpi-v26/ic_launcher.xml'`（自适应图标）
- `aapt2 dump permissions`（合并后 APK 清单）：
  - 应用自身 `AndroidManifest.xml` 声明：`android.permission.INTERNET`、`android.permission.ACCESS_NETWORK_STATE`
  - WorkManager 2.9.1 / androidx 库清单自动合并带入：`android.permission.WAKE_LOCK`、`android.permission.RECEIVE_BOOT_COMPLETED`、`android.permission.FOREGROUND_SERVICE`（库调度器常规声明；App 自身不启动前台服务、不接推送）以及自定义签名级权限 `com.maltese.pet.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`（库动态 receiver 保护）。
- 二进制 `AndroidManifest.xml`（`aapt2 dump xmltree`）：`TodoWidgetProvider` `android:exported="true"` 且含 `APPWIDGET_UPDATE`；`android:usesCleartextTraffic="false"` 与 `networkSecurityConfig` 均已写入；`android:allowBackup="false"` 在源码清单声明。
- 签名：`apksigner verify --verbose` 输出 `Verifies`，v2 签名方案通过（`Verified using v2 scheme: true`），1 个签名者，`CN=Android Debug` RSA 2048（**debug 自签证书**，仅用于内测/开发调试安装，不可作为正式发布签名包分发）。