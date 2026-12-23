# 路线 A：纯内存聊天中继与桌面本机模型桥（T-70 / 2.1.2）

> 目标：让 Android（或其它移动端）用户在远程向自己桌面上的小狗发一句话，由**桌面本机模型**生成回复后送回手机；服务端只做**纯内存短时中转**，不落聊天正文到数据库，也不把桌面本地模型端口暴露到公网。
> 本文覆盖端到端链路、桌面 `src-tauri/src/chat_relay.rs` 实现、本地模型适配、隐私与可用性边界。HTTP 字段精确契约见 `docs/android-todo-sync-protocol.md` §8（已逐字对齐 `src/chat-relay.ts`）。

## 1. 为什么选路线 A

- 桌面本机模型默认监听 `127.0.0.1:8080`（OpenAI 兼容接口），只允许本机访问、无鉴权或弱鉴权，**绝不能**映射公网端口或内网穿透裸奔。
- 客户端均已具备出站连接服务端的能力；服务端已有账号 v2 Bearer 鉴权与限流设施。
- 路线 A 复用既有 `119.91.31.134:8787`（内测 HTTP 白名单）/ 正式 HTTPS 入口，**不需要为聊天开放新端口**，也不需要桌面监听任何入站连接。
- 代价：引入轮询延迟（秒级到十几秒），且正文在**服务端进程内存**与服务端链路上短暂可见（≤60s TTL），内测明文 HTTP 下链路上也有明文风险（必须配合安全组白名单并尽快切 HTTPS）。

## 2. 端到端时序与状态流

```
 Android / 手机端（原发送设备 device A）          relation-worker（内存 Map）              Windows 桌面（独立同步设备 device B）
 ─────────────────────────────────────           ─────────────────────────              ────────────────────────────────────
 ① POST /v1/chat-relay/messages
    { text, request_id? }  (Bearer tokenA)
                                    ───────►   鉴权+限流 → 创建会话:
                                              { fromDeviceId: A,
                                                state: "pending",
                                                text: 用户原文,
                                                expiresAtMs: now+60s }
                                              ◄─────── 200 { request_id, status, ... }
 ② GET /v1/chat-relay/messages/:request_id
    (Bearer tokenA, 每 1.5–3s 轮询一次)
       （轮询期间: PC 未心跳则 status="pc_offline"；PC 在线则 "pending"/"processing"）

                                               ③ POST /v1/chat-relay/poll  { limit: 5 }
                                                  (桌面聊天桥，独立 tokenB 鉴权，刷新 PC 心跳)
                                               ◄─────── 200 { messages: [{request_id, text, ...}] }

                                                                                    ④ 校验 request_id/正文/未过期并去重；
                                                                                       调用 local_chat 本机模型生成回复
                                                                                       → 立即 drop(用户正文)
                                                                                       → sanitize_reply_text(≤6000B)
                                                                                    ⑤ POST /v1/chat-relay/replies
                                                                                       { request_id, text: 回复 }
                                               会话置 replied:
                                               session.text = "" (原文立即清零!)
                                               replyText = 回复, replyExpiresAtMs = ...
                                               ◄─────── 200 { ok: true, status: "replied", ... }

 ⑥ 下一次 GET 拿到 status="replied", reply_text="..."
    立即渲染到本地聊天 UI，随后立刻：
 ⑦ POST /v1/chat-relay/messages/:request_id/ack
    （或用户关闭会话/取消时调 DELETE /messages/:request_id）
                                    ───────►   立即删除内存会话（原文/回复全部清零）
                                              200 { ok: true, deleted: true }
```

**归属隔离原则（非常重要）**：

- 只有**原发送设备 `device A`** 能通过 `GET /messages/:id`、`POST .../ack`、`DELETE /messages/:id` 操作这条会话；同账号的 PC（`device B`）拿 `tokenB` 调 `GET /messages/:id` 会收到 **404 `not_found`**。
- 因此 PC **必须**通过 `POST /poll` 拿待回复列表，不能尝试按 ID 用 GET 去搜手机的消息。
- 手机在 `ack` 之后也会查不到该会话（404），所以**必须先确认回复已渲染到本地聊天历史再发 `ack`**；建议手机本地把已 ack 的 `request_id` 记为已完成，后续遇到 404 不报错重试。

## 3. 桌面聊天桥（`src-tauri/src/chat_relay.rs`）实现细节

### 3.1 开关、鉴权复用与模型配置

- **开关默认关闭**：`sync_meta["chat_relay_enabled"]` 存 `"1"` 开启、`"0"`/不存在为关闭。关闭时不轮询，主循环空转（1s tick 检查开关）。
- **共享独立同步会话**：聊天桥**不单独登录**，复用 `todo_sync.rs` 的独立 keyring 会话（service `com.maolouis.maltese.todo-sync`）与 `authorized_sync_request` 请求函数：
  - 401 时进入全局 Mutex **单飞刷新**（先重读 keyring 看是否已被另一路并发请求轮换过 `device_token`，未轮换才调 `POST /v1/auth/refresh` 拿新 `device_token`——服务端 `refresh` 会立即让旧 `device_token` 失效），随后重试原请求一次；
  - refresh 遇 429 记录冷却 `cooldown_until_ms`；refresh 401/403 清除 token 并置 `needs_login = "1"`，聊天桥暂停直到用户重新登录。
- **模型配置纯内存注入**：`chat_relay_configure_model` 接收 `{ base_url?, model?, api_key? }`（具体参数签名以命令定义为准），存入进程内 `Mutex` 内存状态，**不落盘、不写 keyring、不写 SQLite**；重启应用后需重新注入，前端 `src/todoSync.ts` 的 `syncChatRelayModelConfig` 会在桥运行时从本机配置 `loadLocalChatConfig()` 与当前形象 `loadPetCharacter()` 自动读取注入。

### 3.2 轮询、心跳与退避节奏

- 主循环 1s tick 一次检查开关、到点时间（`next_poll_at_ms`）和内存里是否有模型配置/凭据。
- **保活心跳窗口对齐**：服务端 PC 在线窗口是 **30s**（30s 内无 `poll`/`replies` 就会把手机端状态显示为 `pc_offline`），因此桌面桥在开启且无积压消息时的空批轮询间隔为 **4s**（远低于 30s，保证手机端看到 `pc_online: true` 的及时性）。
- **批次节奏**：每次 `POST /poll` 请求体为 `{"limit": 5}`（`POLL_BATCH_LIMIT = 5`）；一批处理完并提交回复后约 **1.5s** 拉下一批，直到队列清空后回到 4s 空闲轮询。
- **错误与退避**（源码 `handle_poll` / `set_error_state` 对齐）：
  - HTTP **429**：进入 `RATE_LIMITED` 状态，按响应 `retry_after`（秒，缺省 30，clamp 到 5..3600s）退避；
  - HTTP **503**：视为 `RELAY_DISABLED`（含 `CHAT_RELAY_ENABLED=0` 或服务端维护），退避 **60s** 后重试；
  - HTTP **401**：置 `NEEDS_LOGIN`（若因并发刷新最终仍失败），等待 **30s**（若刷新链路已清 token 置 `needs_login=1` 则持续等待重新登录）；
  - 其它网络/5xx 错误：按 `consecutive_errors` 递增的退避序列 **5s → 15s → 30s → 60s** 封顶。
  - 只把静态大写错误码（`chars` 仅允许 `A-Z_` 且长度 ≤32，如 `CHAT_TIMEOUT`、`RATE_LIMITED`、`NEEDS_LOGIN`）写入 `last_error_code` 并发给前端；模型报错原文、HTTP 响应体、URL 中的参数一律不写状态。

### 3.3 调用桌面本机模型（`local_chat::generate_chat_relay_reply`）

在 `src-tauri/src/local_chat.rs` 尾部新增导出函数（复用桌面本机聊天同一套本地服务地址、模型名与凭据）：

- 默认连本机 OpenAI 兼容端点（如 `http://127.0.0.1:8080/v1/chat/completions` 或由 `localChat` 配置指定的 `base_url`），使用注入的模型名与可选 `api_key`。
- 参数收敛：`max_tokens: 256`、`enable_thinking: false`、`reasoning_effort: "none"`，强制简短、不暴露思维链，避免回复正文膨胀或夹带推理内容。
- 超时：连接超时 **10s**、总超时 **45s**（远小于 60s 原文 TTL，给回复上传留出窗口；若模型 45s 未返回，这条回复大概率已过窗口，放弃并在状态里只记 `CHAT_TIMEOUT`）。
- **不落聊天历史**：与用户在桌面上主动聊天的流程分离，不写入本地聊天记录文件/usage 历史，不写 stdout/日志正文。
- 多语言角色设定：从当前小狗形象（`character`，如小鸡毛/小白）注入人设提示，让手机端收到的语气符合对应角色。

### 3.4 回复清理与零落盘承诺

- 模型返回文本后，桌面桥**立即 `drop` 用户原始 prompt 字符串**（不再保留在桥内存结构里，也不放进 `emit` 负载）。
- 提交前经 `sanitize_reply_text`：
  - 去除控制字符 `[\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{7f}-\u{9f}]`（保留 `\t\n\r` 常规空白并满足服务端 `chat-relay.ts` 控制字符正则要求，保证不会触发 400 拒绝）；
  - **UTF-8 安全截断到 ≤ 6,000 字节**（`CHAT_REPLY_MAX_BYTES = 6_000`，小于服务端 8192B 上限且按字符边界截断不切碎多字节汉字）。
- 前端状态事件 `chat-relay-status` 只包含：开关状态、是否在处理中、处理/成功/失败计数、模型名称字符串、最后静态错误码——**绝不含 `request_id` 对应正文、用户 prompt 或回复文本**（连 `request_id` 也不写入日志/错误状态）。

## 4. 服务端纯内存实现（`src/chat-relay.ts`）要点

- 存储结构：模块级 `Map`（按 `accountId` 分桶 `bucket.sessions: Map<requestId, RelaySession>`）。除限流器 `consumeRateLimit` 往既有 `rate_limits` 表写**哈希计数桶**外，所有 handler **不执行任何业务 SQL、不读写文件、不碰 KV、不打印含正文的日志**。
- 生命周期与抹除：
  - 用户原文：创建后 `expires_at_ms = created_at_ms + 60_000`，到期即视为 `timeout` 并在清理时抹除；**一旦回复成功，立刻 `session.text = ""` 把原文置空**（实测代码注释即「回复产生后用户原文立即释放」），此后内存里只剩回复正文。
  - 回复正文：`reply_expires_at_ms = min(repliedAtMs + 60s, expiresAtMs + 60s)`，到期清理；`ack` 或 `DELETE` 即时清除整个会话。
  - 超时壳：未回复超时的会话在超时后最多再保留 `CHAT_TIMEOUT_RETAIN_MS = 60s` 供发送方查到 `timeout` 状态，过期从 Map 移除。所有访问路径（send/poll/replies/get 时的惰性清扫）都会顺带清理过期桶。
  - 单账号未回复未过期会话 ≥ 20 → `429 queue_full`（retry 5s），防止恶意或失控客户端把内存队列撑爆。
- 幂等与重投：
  - 手机重试同一 `request_id` 且 `text` 完全一致（未过期未回复）返回 `deduplicated: true`；冲突返回 `409 request_conflict`。
  - PC 拉取后若 10s（`CHAT_PROCESSING_REDELIVER_MS = 10_000`）未提交回复，`poll` 会重投同一 `request_id`（at-least-once）。桌面桥应避免同一 `request_id` 并发重算（串行处理当前批次/记录正在处理的 ID）；即使因极端延迟对同一 `request_id` 调了两次 `replies`，服务端第二次也会返回 `{ ok: true, deduplicated: true }` 并保持第一次的回复不被覆盖。
  - 过期后才提交回复返回 HTTP 200 `{ ok: false, status: "timeout", reason: "reply_expired" }`，桌面桥收到后静默丢弃不报错重试。

## 5. 可用性、延迟与失败场景预期

| 场景 | 行为 | 用户感知与客户端对策 |
| --- | --- | --- |
| 桌面未开启聊天桥 / 未登录 / 未配模型 | PC 不轮询，`pc_online` 30s 后变 false | 手机发送后很快看到 `status: "pc_offline"`（前 30s 若曾在线则先 `pending`，心跳过期后 `pc_offline`）；提示「电脑不在线或聊天助手未开启」 |
| PC 上线但 60s 内未能回复 | 原会话 `expires_at_ms` 到期 → `timeout` | 手机提示超时、允许重发；即使 PC 第 65s 才生成完回复，`replies` 也返回 `reply_expired`，不会把过期回复突兀塞给手机 |
| 服务端重启 / 升级 | 内存 Map 清空 | 手机正在等待的请求会 404（已被清掉）或超时；手机端对 404 停止轮询并提示重新发送，不 crash、不无限重试 |
| 内测明文 HTTP 被篡改/截获 | 链路上 `text` 与回复可见 | 必须限制腾讯云安全组源 IP 白名单，并尽快上 HTTPS（见协议文档 §9.3） |
| 模型回复含异常控制字符/超长 | 桌面 `sanitize_reply_text` 已预清理并截断到 ≤6000B | 若仍因非空校验（如全是不可见空白字符 trim 后为空）400，桌面视为该条失败放弃，不计重试风暴 |

## 6. 验收与测试

- 服务端单测 `relation-worker/tests/chat-relay.test.ts` 覆盖：TTL 到期、原文回复后立即清零（`_inspectChatRelayMemoryForTests()` 验证 `userTextBytes` 归 0）、回复 TTL 与 `ack`/`DELETE` 清除、跨设备 `GET` 404、队列满 `queue_full`、10s 重投与回复去重、`reply_expired` 的 200 形状、开关 503、限流桶、超长 413、控制字符与额外字段 400、中文金丝雀在日志与数据库中零出现。
- 隔离实机演练（WSL Node 22.22 + F 盘临时库，详见 `docs/t31-tencent-server-runbook.md`）：已实测运行中服务 `POST /v1/chat-relay/messages` 200、原设备 `GET` 派生 `pc_offline`（`pc_online:false`）、同账号第二设备 `GET` 404、`DELETE` 200 `{deleted:true}`，且服务日志中聊天金丝雀出现次数为 0。
- 桌面 Rust 单测（`chat_relay.rs` 内测试及 `todo_sync/tests.rs` 相关用例）覆盖：回复清洗/UTF-8 截断 ≤6000B、开关默认关、状态快照不含正文、错误码白名单过滤。
- **Android 端接入状态**：路线 A 的 Android 聊天客户端（发送/轮询/ack UI 与本地历史展示）由 Track 2 在 `E:\Maltese\Maltese\T-70-Android-App` 接入，本次 Track 1 未修改 `android/`。
