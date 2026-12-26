# 桌面待办双向同步（T-70 · Windows）

> 实现范围：仅 Windows 桌面端（`src-tauri/src/todo_sync.rs`、`relation_proxy.rs`、`src/todoSync.ts`、`src/SyncSettings.tsx`、`src/PinnedTodo.tsx` 等）。Android 由 Track 2 独立开发。
> 上游协议与接口字段定义见 `docs/android-todo-sync-protocol.md`；路线 A 聊天桥详见 `docs/chat-relay-route-a.md`。

## 1. 总体架构与数据流

桌面待办的真实数据源仍是前端的 `localStorage["focusd-island-todos"]`（JSON 数组），Rust 不长期持有权威待办副本，而是负责**鉴权/令牌保管、HTTP 拉推、LWW 合并决策、墓碑与 quarantine 持久化、两阶段提交保护**。

```
localStorage["focusd-island-todos"]  ◄──────┐
   ▲  仅 source_local_todos_json 未变才写入  │ 读取本地快照
   │  + 派发 maltese-todos-updated 重载       ▼
src/todoSync.ts（单飞/防抖/事件桥） ──invoke──► todo_sync::todo_sync_sync_now(local_todos_json)
                                                │  ├─ 读 sync-meta.sqlite（游标/outbox/基线/quarantine）
                                                │  ├─ GET  /v1/sync/pull?since_seq=<cursor>&limit=200
                                                │  ├─ LWW 合并 → 计算 outbox（≤20 条 & ≤12KB 装包）
                                                │  ├─ POST /v1/sync/push 与二分/隔离
                                                │  └─ 返回 { status, commit_token, source_local_todos_json,
                                                │           local_todos_json, needs_commit }
                                                ▼
                       前端比对 localStorage 当前值 == source_local_todos_json？
                          ├─ 否：放弃本次本地写入（不提交游标），下次再同步
                          └─ 是：写 localStorage + 同步派发 maltese-todos-updated（applyingLocal 抑制回环）
                                 → invoke("todo_sync_commit_local_write", { commitToken })
                                 → 同一事务写游标 / 基线 content_sig / 消费已同步删除 / 清理已确认 outbox
```

> **为什么拆两段**：如果 Rust 直接改 localStorage 或先推进游标再让前端写，期间用户编辑待办就会被覆盖或丢失同步记录。两阶段提交保证「游标推进」与「前端落盘」原子一致：用户中途改过待办时不提交游标，下次拉推自然带上最新编辑。

## 2. 本地持久化与密钥位置

| 存储介质 | 位置 / 标识 | 内容与安全约束 |
| --- | --- | --- |
| Windows 系统 keyring（凭据管理器） | service = `com.maolouis.maltese.todo-sync`；user = `device_token`、`refresh_token` | 独立会话令牌；不写 localStorage、不写日志。抽象为 `TokenStore` trait，测试使用内存 `MemoryTokens` |
| 同步元数据库（rusqlite SQLite） | `paths::legacy_root()/todo-sync/sync-meta.sqlite`（Windows 即 `%APPDATA%\com.maolouis.maltese\todo-sync\sync-meta.sqlite`） | 只存同步元数据：`last_seq` 游标、`baseline`（`content_sig` 基线）、本地 outbox / 待推变更状态、`explicit_deletions`（显式删除 ID 集）、`quarantine_items`（隔离项及其正文与 `content_sig`）、`sync_meta` KV（`enabled`、`account_id`、`device_id`、`needs_login`、`cloud_cleared_paused`、`cooldown_until_ms`、`chat_relay_enabled` 等） |
| 关系插件 session（localStorage） | 键 `"maltese-relation:session"` | **只读预填** `account_id` 方便用户登录，绝不拿它的 token 去调同步接口，也绝不覆盖插件 session |

- **短连接纪律**：`MetaStore` 每次方法调用打开短连接并设置 `PRAGMA busy_timeout = 5000`（5s），**绝不把 `rusqlite::Connection` 跨 `.await` 持有**（避免阻塞线程/跨 await 非 Send 编译问题与锁争用）。
- **登出不连坐**：同步登出只撤销自己登录得到的 `device_id`（`DELETE /v1/devices/:id`），删除自身 keyring 令牌，不碰关系插件的登录态；账号 `recover` 会吊销全部设备时，本模块 401 后同样只清自身令牌进入 `needs_login`。

## 3. 配置与状态机

- `todo_sync` 功能开关存于 `sync_meta["enabled"]`（`"1"` / `"0"`），**首次使用默认未开启/未登录**，用户在设置面板主动开启并输入 `account_id` + 密码登录。
- 登录端点调用 `/v2/auth/login`（`device_name` 固定 **`"Maltese-Windows-Sync"`**，独立于关系插件设备名），成功后保存 `device_token` / `refresh_token` 到 keyring，`needs_login` 置 `"0"`，立即触发一次完整同步。
- 关键 meta 状态：
  - `needs_login = "1"`：refresh 返回 401（或登录态被 recover 撤销）时设置，后台定时不再发 tick，UI 提示重新输入密码登录；
  - `cooldown_until_ms`：遇到 429 限流时按 `retry_after` 写入，冷却期间后台定时跳过；
  - `cloud_cleared_paused = "1"`：拉取收到 `reset_reason = "cloud_cleared"` 时置位，**暂停一切自动 push**，直到用户在 UI 确认「云端已清空，如何处理本地」后由 `todo_sync_confirm_cloud_clear` 处理（确认后以游标 0 全量重拉，重拉期间的本地保留策略遵循命令参数与服务端 LWW）。

### 后台定时（`todo_sync::start_background_tasks`）

- 在 `lib.rs` setup 钩子启动（`todo_sync::start_background_tasks(app.handle().clone())`）：循环 `tokio::time::sleep(30s)`，仅当同时满足 `enabled == "1"`、`needs_login != "1"`、`cloud_cleared_paused != "1"` 且不在 429 冷却期时，向前端 emit `todo-sync-tick`（负载 `()`）。
- 前端 `todoSync.ts` 在模块加载时（模块底部直接调用一次 `startTodoSyncBridge()`，内部先检查 `isTauri()` 与 `getCurrentWindow().label === "main"`，非 Tauri 环境/非主窗口立即返回；重复调用幂等）监听事件并单飞执行 `sync_now`。这样即使用户从不打开设置面板，只要开了总开关后台也会同步。

## 4. 合并、墓碑、防回环与隔离规则

### 4.1 拉前推后（pull-before-push）

一次 `sync_now` 顺序：
1. **拉取阶段**：按本地游标 `last_seq` 分页 `GET /v1/sync/pull?since_seq=<last_seq>&limit=200`（`PULL_PAGE_LIMIT=200`，最大页数保护 `MAX_PULL_PAGES=250`）：
   - 用响应 `next_seq` 更新游标（**不拿 `todo_seq` 或 push 返回值推进 `last_seq`**）；
   - 若 `has_more == true` 且 `next_seq <= 本次进入页前的游标`，立即中止并报 `CURSOR_STALL`（防服务端游标不前进死循环）；
   - 若 `reset_required == true`：游标归零；`cloud_cleared` 走暂停确认（见上），`retention_expired`/`cursor_ahead` 从 0 全量重拉（保留本地 outbox）。
2. **合并远端项到本地**：按 LWW（`updated_at_ms` 毫秒大者胜）与 `baseline` 比较：
   - 远端较新且覆盖基线 → 应用到本地待合并结果；远端 `deleted=true` 墓碑 → 本地移除对应项（墓碑本身不写入 UI 列表）；
   - 本地有未同步修改（与基线 `content_sig` 不同或不在基线）时，本地修改分配**单调递增 `updated_at_ms`**（`assign_monotonic_timestamps`，保证大于本次观测时间且单调，避免同毫秒/时钟回拨导致自己改的被旧值覆盖），与远端做 LWW 比较。
3. **生成 outbox 并推送**：
   - 只把「相对基线真实变化」的项转为 `op_id: <UUID>` 的变更项；**仅用户在 `explicit_deletions` 中显式删除的项才生成 `deleted=true` 墓碑**（`App.tsx` 的 `deleteTodo` 调用 `notifyTodoExplicitlyDeleted(id)` 通知桥，Rust `todo_sync_note_explicit_delete` 记录）；跨午夜/日期滚动自动归档**绝不进 `explicit_deletions`**、不打墓碑。
   - 贪心装包：`PUSH_MAX_OPS = 20` 条且序列化 body ≤ **`PUSH_MAX_BYTES = 12_000`（12KB）**，保留对服务端 16KB 硬上限的安全余量。
   - 响应 `results`：`applied`（或 stale 收敛）的项**回写服务端返回的规范 `item`**（含服务端规范 `title`、`created_at`、`updated_at_ms` 等，消除因 5 分钟未来截断/trim 差异造成的 echo 循环），并更新基线 `content_sig`、从 outbox/显式删除集中移除。
   - push 返回的 `todo_seq` **只作诊断**，不推进 `last_seq`；下一轮 pull 会自然拉到自己刚推的项（echo-free 合并后不会再次产生 outbox）。

### 4.2 400 / 413 递归二分与 quarantine

- push 遇到 400 或 413：把当前批次对半拆成两小批递归推送，直到单条仍失败：
  - 单条入 `quarantine_items`，记录 `item_id`、`content_sig`、完整本地正文快照和原因；
  - **quarantine 项保留本地正文，不被远端较旧/墓碑项直接抹掉本地可见文本**；**同一 `content_sig` 未改变时不重复推送**（避免每 30s 必报一次 400 刷屏限流）；
  - 用户修改该条标题/正文后 `content_sig` 变化，自动脱离隔离重试；用户也可通过 `todo_sync_clear_quarantine` 手动清除/重试隔离项（UI 显示隔离条数与提示 `t.todoSync.quarantineNote`）。

### 4.3 清除云端与恢复确认

- `todo_sync_clear_cloud_data`：调用 `DELETE /v1/sync/data`（不带 body；代理白名单仅放行无 query 或 `confirm=DELETE_CLOUD_SYNC_DATA`）。成功后本地游标归零并进入需要确认的安全态，UI 通过二次确认按钮防误触。
- `todo_sync_confirm_cloud_clear`：处理 `cloud_cleared` 恢复确认（游标归零、按确认语义清理本地基线/同步标记并执行一次拉取），避免已清空的云端被旧客户端悄悄灌满。

## 5. 防回环三件套与前端事件流

| 防线 | 位置 | 作用 |
| --- | --- | --- |
| 1. `baseline` + `content_sig` | Rust `sync-meta.sqlite` | 区分「本地真实新增/编辑」与「上一轮已同步/刚从远端拉回的项」，已对齐基线的项不重复入 outbox |
| 2. 两阶段 `commit_token` | `todo_sync_sync_now` + `todo_sync_commit_local_write` | 只有当 `localStorage["focusd-island-todos"]`（null 归一为 `"[]"`）仍等于 `source_local_todos_json` 时才写 localStorage 并调用 `commit_local_write`；提交时再核对账号未变（否则返回 `COMMIT_ACCOUNT_MISMATCH`），同一事务写游标/基线/消费删除/outbox |
| 3. `applyingLocal` 布尔抑制 | `src/todoSync.ts` | 写 localStorage 并派发 `maltese-todos-updated` 期间设置 `applyingLocal = true`，监听器识别到该标志忽略本次变更事件，不打回 `sync_now` 死循环 |

### 事件与桥接清单

- **Rust → 前端事件**：
  - `todo-sync-tick`：后台 30s 条件触发（启用中 + 非 `needs_login` + 非 `cloud_cleared_paused` + 非冷却期），前端收到后读最新 localStorage 并防抖触发同步；
  - `todo-sync-changed`：状态变化时携带最新同步状态快照（`build_status`）供设置面板实时刷新；
  - `chat-relay-status`：聊天桥状态/计数/模型名/最后静态错误码变化（`chat_relay.rs` 发出，负载不含聊天正文）。
- **前端桥内监听**：`todo-sync-tick`、`todo-sync-changed`、`storage`（跨标签页/窗口 localStorage 变动）、`maltese-todos-updated`（本窗口应用内待办变更，由 `App.tsx` 原有保存路径或桥自身派发）、窗口 `focus`；统一防抖 + 模块级 `inFlight` 单飞（正在跑的一轮未完成时不并发重入，记一次尾随触发）。
- **UI 通知删除**：`App.tsx` 中 `deleteTodo` 第一行合并调用 `notifyTodoExplicitlyDeleted(id)`（`src/SyncSettings.tsx` 从 `./todoSync` re-export，避免为桥接给 `App.tsx` 增加额外行数触发 `item130` 行数守卫）；`src/PinnedTodo.tsx` 保留 `Todo` 扩展字段（`created_at`/`started_at`/`active_since`/`elapsed_ms`/`completed_at` 等，不再窄化丢字段），并在 `maltese-todos-updated` 时重载。

## 6. Tauri 命令清单（`lib.rs` `generate_handler!` 已注册）

### 待办同步（11 个 `todo_sync_*` 命令）

| 命令 | 作用 |
| --- | --- |
| `todo_sync_status` | 返回同步开关、登录/冷却/暂停状态、待推数、隔离数、最后错误静态码等 |
| `todo_sync_set_enabled` | 开启/关闭待办同步（关闭后停止后台 tick 与聊天桥所需轮询之外的同步请求） |
| `todo_sync_login` | 使用独立设备名 `Maltese-Windows-Sync` 调 `/v2/auth/login`，token 入 keyring |
| `todo_sync_logout` | 撤销自身 `device_id`、清除 keyring 令牌并置未登录态（不影响关系插件登录态） |
| `todo_sync_confirm_cloud_clear` | 用户确认后从 `cloud_cleared` 暂停态恢复（游标归零全量同步） |
| `todo_sync_clear_cloud_data` | 调 `DELETE /v1/sync/data` 清空云端本账号同步数据（UI 二次确认后调用） |
| `todo_sync_set_mobile_manifest` | 上传白名单移动插件清单（`PUT /v1/sync/mobile-manifest`，仅 `entries:[{id}]`） |
| `todo_sync_note_explicit_delete` | 记录用户显式删除的 todo id 到 `explicit_deletions`（唯一生成墓碑的来源） |
| `todo_sync_clear_quarantine` | 清理隔离项状态允许重试 |
| `todo_sync_sync_now` | 执行一轮「拉 → 合并 → 推」，返回两阶段结果（`commit_token` 等），不直接改 localStorage |
| `todo_sync_commit_local_write` | 前端确认 localStorage 未变后提交游标/基线/消费 outbox 与删除（单事务） |

### 聊天桥（3 个 `chat_relay_*` 命令，详见 `docs/chat-relay-route-a.md`）

`chat_relay_status`、`chat_relay_set_enabled`、`chat_relay_configure_model`。聊天开关存 `sync_meta["chat_relay_enabled"]`（**默认关**），与待办同步开关相互独立；模型配置（含 `api_key`）只存进程内存 `Mutex`，**绝不写磁盘/keyring/SQLite**。

## 7. 网络出口代理（`relation_proxy.rs`）与内测明文白名单

同步与聊天桥所有出站请求都经过桌面统一后端代理 `relation_proxy.rs` 的安全策略与路由白名单（不在白名单的路由直接拒绝，不携带凭证外发）：

- **请求体上限**：`BODY_LIMIT_BYTES = 16 * 1024`（16KB）；**响应体上限 64KB**；HTTP client 配置 `redirect(none())`（拒绝跟随重定向到其它主机泄漏 Bearer）与 `no_proxy()`（不走系统代理直连目标），超时受控。
- **本组放行路由（精确）**：
  - 账号：`POST /v2/auth/login`、`POST /v1/auth/refresh`、`DELETE /v1/devices/:id`；
  - 同步：`POST /v1/sync/push`、`POST /v1/sync/todos/push`、`GET /v1/sync/pull`、`GET /v1/sync/todos`、`GET /v1/sync/snapshot`、`GET|PUT /v1/sync/mobile-manifest`、`GET|PUT /v1/sync/manifest`、`DELETE /v1/sync/data`；
  - 聊天：`/v1/chat-relay/*` 全套（`POST /messages`、`GET|DELETE /messages/:id`、`POST /messages/:id/ack`、`POST /poll`、`POST /replies`）。
- **Query 严格校验（`validate_query_for_route`）**：只允许该路由白名单键（如 pull 的 `since_seq`/`limit`、snapshot 的 `todo_seq`/`manifest_seq`）；拒绝非白名单键、重复键、空值、百分号编码（`%`）与非法字符；`DELETE /v1/sync/data` 只允许「无 query」或字面值 `confirm=DELETE_CLOUD_SYNC_DATA`。
- **管理员命令**：`relation_admin_status`、`relation_admin_unlock`（ticket 机制）、`relation_admin_set_password`、`relation_admin_set_endpoint`、`relation_admin_reset`、`relation_admin_lock`。
- **端点 URL 规范化与内测精确明文**：
  - 代码顶部单次定义常量 `BETA_CLEARTEXT_ENDPOINT = "http://119.91.31.134:8787"`。
  - 默认允许内测明文开关开启：除必须精确等于 `http://119.91.31.134:8787`（忽略末尾 `/` 后逐字符比对）外，**还额外要求**规范化前原始 trimmed 字符串原串匹配，防止 `reqwest::Url` 把 `http://119.91.31.134.:8787`（尾随点 FQDN）、大小写/编码变体或解析器归一化后的异常地址误判为合法 IP 而放行（该回归有专门单测覆盖）。
  - 环境变量 `MALTESE_RELATION_ALLOW_BETA_CLEARTEXT="0"` 或 `"false"` 可彻底关闭内测明文例外；关闭后非回环地址必须 `https://`（回环 `127.0.0.1` 调试地址规则不变）。
  - 风险：内测 HTTP 链路上密码、Bearer token、待办标题明文可见，且可能被篡改 LWW 内容；必须配合腾讯云安全组源 IP 白名单，正式收口 `https://`（见协议文档 §9.3）。

## 8. i18n 与设置界面

- 新增顶层 i18n 命名空间 `t.todoSync`，同步加入 `src/i18n/types.ts`、`src/i18n/locales/zh-CN.ts`、`src/i18n/locales/en.ts`（约 47 个字段，含函数型文案 `quarantineNote(count)`、`chatModelInfo(model)`、`errorPrefix(code)`）。
- 设置面板组件 `src/SyncSettings.tsx`（样式 `src/SyncSettings.css`）所有用户可见文案走 `t.todoSync`，包含：
  - 同步总开关、服务器地址显示/管理员修改提示、`account_id` 与密码登录/登出、手动「立即同步」按钮；
  - 同步状态与最近同步时间、待推送条数、隔离条数提示、错误静态码展示（不展示服务端/请求体原文）；
  - 「清除云端同步数据」（二次确认弹窗）与 `cloud_cleared` 暂停恢复确认入口；
  - 路线 A 聊天桥独立开关与当前注入的模型信息说明（不展示 API key）。

## 9. 测试覆盖摘要

- Rust `src-tauri/src/relation_proxy_tests.rs`（白名单、URL 归一化绕过如尾随点 FQDN、query 严格校验、16KB/64KB 限制、内测开关）与 `src-tauri/src/todo_sync/tests.rs`（mock server 下 LWW、显式删除墓碑、跨午夜归档不打墓碑、游标空洞/前进保护、push 后游标不被 `todo_seq` 污染、400 二分隔离、隔离不被远端覆盖、清云端确认、`auth/refresh` 单飞轮换、401 清 token、跨午夜等 32 项 T-70 测试通过）。
- 前端 `src/todoSync.ts` 由独立测试文件 **`tests/todo-sync.test.mjs`** 覆盖（Node 26 直接 import 真实 `../src/todoSync.ts`，用 `module.registerHooks` mock `@tauri-apps/api/core`、`@tauri-apps/api/event`、`@tauri-apps/api/window`、`./localChat` 与 `./petCharacters`；在仓库根目录执行 `E:\node.js\node.exe --test tests/todo-sync.test.mjs`），**共 12 个顶层用例**（无嵌套子测试，Node TAP `tests 12 / pass 12` 与文件内 `test(...)` 数一致）：
  1. 常量 `TODOS_STORAGE_KEY` 与纯读取 `readPrefillAccountId`（只读 session 的 `account_id`、异常输入回退 `""`、不读 token 键不发 IPC）；
  2. 非 Tauri 降级：返回结构化关闭状态（`ok:false` 等全字段），模型注入、显式删除与启动桥均为零 IPC no-op；
  3. 自启边界：非 `main` 窗口与非 Tauri 加载模块不自启后台桥（不拉 `todo_sync_status`、不 `listen`）；
  4. 仅显式删除发墓碑：`notifyTodoExplicitlyDeleted` 只对非空 id 在 Tauri 下转发 `todo_sync_note_explicit_delete`（IPC 失败静默吞掉），并静态核对 `src/App.tsx` 中 `notifyTodoExplicitlyDeleted(` 唯一调用点为 `deleteTodo`；
  5. 跨午夜不发删除墓碑：模拟 `rolloverToToday` 归档已完成项后本地只含结转未完成项，更新 localStorage、派发 `maltese-todos-updated` 与执行 `runTodoSyncNow` 全程 `todo_sync_note_explicit_delete` 调用为 0，并静态核对 `rolloverToToday` 源码块只按 `!todo.completed` 结转、不含删除通知；
  6. 本地输入容错：缺失/空串/非法 JSON/非数组 localStorage 统一归一为 `"[]"` 传给 Rust，合法数组字符串原样透传（保证 `sourceLocalTodosJson` 严格字符串比对有效）；
  7. `runTodoSyncNow` 单飞：并发调用 `strictEqual` 同一 Promise、只发一次 `todo_sync_sync_now`，settle 后释放 `inFlight` 可再次同步；
  8. 两阶段提交成功顺序：严格断言「`setItem` 写回 `localTodosJson` → 派发 `maltese-todos-updated` → `todo_sync_commit_local_write({ commitToken })`（提交时 localStorage 已是合并结果）」；
  9. 两阶段提交门控：`needsCommit=false` 或空 `commitToken` 均不写回不 commit；`localTodosJson` 与本地一致时免 `setItem`/免事件但仍 commit 游标；
  10. 两阶段提交回滚保护：请求在途期间用户修改 `localStorage` 时，放弃写回、保留用户新输入且不调用 `commit_local_write`；
  11. 错误分类与重试恢复：Rust 返回的 `needsLogin`/`NEEDS_LOGIN` 与 `cloudClearedPaused`/`CLOUD_CLEARED_PAUSED` 状态原样透传且不 commit；IPC reject（如 `RATE_LIMITED`）原样 reject 且不 commit；`setItem` 抛错映射为 `LOCAL_STORAGE_WRITE_FAILED` 且不 commit；三种失败后 `inFlight` 均正确释放、下一次重试成功；
  12. 后台桥生命周期与防回环：重复 `startTodoSyncBridge()` 幂等返回同一清理函数、启动 4s 定时器、外部 `maltese-todos-updated` 3s 防抖、`applyingLocal` 抑制自身写回回声不排二次同步、`todo-sync-tick` 立即同步、`storage` 键过滤、`stop()` 清空定时器并解绑全部 window 与 Rust 监听、停止后可重启。

  另通过 `tests/item130-track2.test.mjs` 架构守卫（`App.tsx` 对基线净增 ≤30 行约束）。
