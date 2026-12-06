# T-31 M0：Cloudflare Workers 免费层 + WebRTC P2P 联调验证与契约冻结

- 任务：T-31 关系插件统筹（目标 2.0.9，Item #64，子任务 D4）
- 分支：`maolouis/t31-m0-cf-webrtc-spike`（隔离工作树 `E:\Maltese\Maltese\t31-m0-cf-webrtc-spike`）
- 基线：`e8d3eacdf06d051e86acfaf150d3e0619b0ea2d8`（`docs: T-31 服务端方案改为 Cloudflare Workers + WebRTC P2P`）
- 日期：2026-12-04（CST）
- 结论：**M0 契约、D1 schema、白名单校验器、信令包体校验、预算/限流参数已冻结；无头 Edge 与 Chrome 各 6/6 实测通过（含 3 组公共 STUN 的 `srflx` 收集）；本地 Wrangler 运行时因本机 workerd 启动失败未跑通（详见 §10），远端部署唯一前置为 Cloudflare 登录。**

## 0. 交付物与边界

| 交付物 | 内容 |
| --- | --- |
| `relation-worker/` | 独立 Workers 脚手架：`wrangler.toml`、`migrations/0001_init.sql`、`src/contracts.ts`（契约统一出口，按域拆成 `core / presence / signals / datachannel / endpoints`，单文件均 <900 行）、`src/policy.ts`（连接策略/状态机）、`src/index.ts`、单元测试 84 例 |
| `relation-worker/spike/` | 无头浏览器可复现验证：双 `RTCPeerConnection` + `RTCDataChannel` loopback、3 组公共 STUN、STUN 全失败 / WebRTC 禁用回退状态机；实测 JSON 落在 `spike/results/` |
| `docs/t31-m0-spike.md` | 本报告 |

**边界**：没有修改 `src/App.tsx`、根 `package.json`（版本保持 `2.0.8`）、`src-tauri/` 生产代码；没有改动 `E:\Maltese` 主工作树或 `E:\Maltese2`；没有 `git push`、没有合并、没有打 tag、没有发 Release；没有创建任何付费云资源；没有读取或输出任何 token/密钥。

## 1. 老板拍板的 4 项冻结前提 → 实现映射

| # | 拍板内容 | M0 落地 |
| --- | --- | --- |
| 1 | 默认 WebRTC P2P 直连；首次开启弹窗披露公网 IP；设置提供「仅中转」；不买付费 TURN；仅 Cloudflare / Google / Twilio 公共 STUN；NAT/UDP 失败自动回退 Workers 中转 | `STUN_SERVERS` 固定 3 组；`TRANSPORT_POLICY`：`mode=p2p-first`、`paidTurn=false`、`ipDisclosureOnFirstEnable=true`、`relayOnlyToggle=true`、`relayTransport=workers-http-relay`；`CONNECTION_POLICY.iceTimeoutMs=8000`；`reduceTransportState` 覆盖 `p2p → reconnecting → relay` 与 `relay_retry`（5 分钟） |
| 2 | 2.0.9 内部邀请制最多 20 账号；状态中转 60 秒轮询；明确不含群聊 | `MAX_ACCOUNTS=20`、`PRESENCE_POLL_SECONDS=60`；预算函数实测 57,600 req/天、28,800 D1 写/天，占 Free 额度 0.576 / 0.288；D1 无任何群聊表，路由无群聊路径，测试显式断言 8 张表与禁表清单 |
| 3 | 个人定时提醒用托盘常驻 + 应用内提醒；不做服务端 cron/推送；M3 再探索 `ScheduledToastNotification` | `reminder_configs` 只存配置（时间/时区/DND/snooze）；SQL 测试断言无 `cron/queue/scheduled/webhook/push` 原语；`/v1/reminders` 属 M3 |
| 4 | 基于 `origin/release`（`e8d3eac`）隔离工作树；参考 `docs/research-t31-cf-workers-webrtc-delta.md` | 分支基线即 `e8d3eac`；契约按参考文档 §2.2–2.6、§3.3–3.4、§4.3 对齐；`E:\Maltese` 参考文档只读，未修改 |

## 2. 冻结的 v1 API 契约（15 条）

所有响应错误统一为：

```json
{ "error": { "code": "unknown_field", "message": "...", "issues": [ ... ], "stage": "M2", "retry_after_seconds": 5 } }
```

状态码约定：`400` 校验失败（`unknown_field` / `sensitive_field` / `missing_field` / `invalid_format` / `out_of_range` / `invalid_json` / `invalid_body`）、`401` 未认证、`403` 关系/权限、`404` 未知路由、`405` 方法不符（带 `allow`）、`409` 邀请码重放、`413` 包体超限、`429` 限流（带 `retry_after_seconds`）、`501` 未实现（带 `stage`）。

### 2.1 Auth（M1）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `/v1/auth/register` | `{invite_code, device_name, recovery_code_hash?}` | `{account_id, device_token, refresh_token}` |
| POST | `/v1/auth/refresh` | `{refresh_token}` | `{device_token}` |

- `device_token` 为 256-bit 随机值，D1 **只存 SHA-256**（`device_token_hash` / `refresh_token_hash`，长度 64）；明文不落库。
- 注册邀请码一次性、10 分钟过期；同一 IP 每 10 分钟最多 5 次；重放 409。
- 建议 token 时长：device 30 天、refresh 180 天（文档未规定，M1 可调，不作验收硬指标）。

### 2.2 Relations（M1）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `/v1/relations/invite` | 空 | `{code(8 位), expires_at}` |
| POST | `/v1/relations/accept` | `{code}` | `{relation_id, peer}` |
| GET | `/v1/relations` | — | `[{relation_id, peer, status}]` |
| DELETE | `/v1/relations/:id` | — | 解绑（revoke，保留审计行） |

- `peer` 只含 `{account_id, display_name, character_id}`，不含任何设备信息或状态正文。
- 邀请码每账号每 10 分钟最多 5 次；过期/跨关系 403，重放 409；解绑后立即 403。

### 2.3 Presence（M2）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| PUT | `/v1/presence` | `{relation_id, seq, character_id, online, action, vitals, sleep_mode, status_text?}` | 快照写入（60s 一次；状态变化即时写） |
| GET | `/v1/presence/:relation_id?since_seq=` | — | `{peer: PetPresence}` |

- 90 秒无心跳判离线；GET 每设备每分钟最多 10 次；PUT 最小间隔 5 秒。
- 只同步状态，不同步聊天正文；白名单字段见 §3。

### 2.4 RTC 信令（M2）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `/v1/rtc/sessions` | `{relation_id}` | `{session_id, ice_servers, expires_at, signal_ttl_seconds}` |
| POST | `/v1/rtc/sessions/:id/signals` | `{kind, seq, payload, ttl_seconds?}` | `{signal_id, seq, expires_at}` |
| GET | `/v1/rtc/sessions/:id/signals?since_seq=` | — | `{signals: [...]}` |
| POST | `/v1/rtc/sessions/:id/close` | — | 关闭会话（bye 收尾） |

- `ice_servers` 固定下发 3 组公共 STUN（`stun:stun.cloudflare.com:3478`、`stun:stun.l.google.com:19302`、`stun:global.stun.twilio.com:3478`）。
- `kind` 只允许 `offer | answer | ice | bye`；**answer 是信号类型，不设独立的 `/answer` 端点**。
- 包体上限：SDP（offer/answer）8,192B；单条 ICE 2,048B；bye 2,048B；单请求总计 16,384B；超限 413。
- `session_id` 只从路径读取；body 携带 `session_id` 按 `400 unknown_field` 拒绝（防伪造）。
- 信令 TTL 固定 120 秒，不可协商（`ttl_seconds=60` → 400）；每关系同时最多 1 个 active session；建连期 1 秒轮询，连上即停。
- 每 IP 每分钟最多创建 10 个会话；POST 信号最小间隔 2 秒。

### 2.5 Reminders（M3）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/v1/reminders` | — | 本人配置列表 |
| PUT | `/v1/reminders` | ReminderConfig | 写入/更新 |
| DELETE | `/v1/reminders/:id` | — | 删除 |

```ts
interface ReminderConfig {
  reminder_id: string;
  kind: "water" | "off_work" | "stand_up";
  local_time: string;            // "HH:MM"
  repeat_rule: "daily" | "weekdays";
  enabled: boolean;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
  timezone?: string;
  snooze_minutes?: 5 | 10 | 15;
  snooze_max?: number;           // 0–3
  updated_at: number;
}
```

服务端**只存配置，不调度、不推送**；执行端为托盘常驻 + 应用内提醒。

## 3. PetPresence：严格白名单 DTO

```ts
type NetworkAction =
  | "idle" | "attention" | "working" | "affectionate" | "eating" | "sleeping"
  | "celebrate" | "playing" | "held" | "shy" | "relax" | "upset";

type PetCharacter = "xiaobai" | "xiaojimao" | "duo" | "unknown";
type SleepMode = "manual" | "idle";
type PetVitals = { energy: number; mood: number; bond: number; focus: number }; // 每项 0–5 整数

interface PetPresence {
  account_id: string;        // UUID
  display_name: string;      // 1–24 可见字符
  character_id: PetCharacter;
  online: boolean;
  action: NetworkAction;
  vitals: PetVitals;
  sleep_mode: SleepMode | null;
  status_text?: string;      // 清洗后 ≤40 code point
  updated_at: number;        // 整数秒
  seq: number;               // 0..2^31-1
}
```

校验器 `validatePetPresence(input, { mode: "full" | "put" | "datachannel" })`：

- **白名单优先**：字段不在对应模式白名单 → `400 unknown_field`；命中敏感字段 → `400 sensitive_field`。
- 敏感字段含 `message / text / body / content / chat / chat_text / clipboard / notification / todo / todo_title / title / path / window / window_title / window_x / screenshot / image / attachment / transcript / token / api_key` 等（精确表 + 下划线词根规则）。
- `status_text` 豁免 `text` 词根，但清洗流程为：NFKC → 去 HTML → 去链接 → 换行折叠 → 去控制/零宽 → 折叠空格 → 去首尾 → 按 code point 截断 40 字；清洗后为空 → 400（不静默吞字段）。
- `vitals` 为嵌套白名单，只允许 `energy/mood/bond/focus`，缺项/越界/非整数/嵌套未知字段均 400。
- `sleep_mode` 只接受 `null / "manual" / "idle"`；**布尔值（文档 §3.4 示例中的 `false`）按笔误处理，返回 400**（见 §11）。
- `updated_at` 秒级、允许 `now-1h .. now+5min`；`ts`（DataChannel）毫秒级、允许 `now-10min .. now+5min`；`seq` 为 0..2^31-1。

三种模式的字段集：

| 模式 | 字段 |
| --- | --- |
| full（GET 响应） | `account_id, display_name, character_id, online, action, vitals, sleep_mode, status_text?, updated_at, seq` |
| put（PUT 请求） | `relation_id, seq, character_id, online, action, vitals, sleep_mode, status_text?` |
| datachannel | `seq, online, action, vitals, sleep_mode, status_text?, ts` |

## 4. DataChannel 消息协议

只允许 4 种 `t`，单条 ≤2,048B：

```ts
type DataChannelMessage =
  | { t: "presence"; seq: number; online: boolean; action: NetworkAction;
      vitals: PetVitals; sleep_mode: SleepMode | null; status_text?: string; ts: number }
  | { t: "ping"; ts: number }
  | { t: "pong"; ts: number }
  | { t: "bye" };
```

- 消息 >2KB → 关闭通道并回退 relay。
- 未知 `t` → 丢弃（drop），不关通道。
- `presence` 字段不合法 → 关闭通道并回退 relay。
- `ping/pong` 只允许 `t + ts`，`ts` 需在 ±时钟窗口内；`bye` 只允许 `t`。
- `presence` **不带** `account_id/display_name/character_id`——身份由已建立的通道确定，减少泄漏面。

## 5. D1 schema（8 张表 / 10 个索引）

`migrations/0001_init.sql`：

| 表 | 关键列与约束 |
| --- | --- |
| `accounts` | `account_id` PK、`display_name`、`invite_code_hash` UNIQUE、`recovery_code_hash`、`status`、`created_at`、`revoked_at` |
| `devices` | `device_id` PK、`account_id` FK、`device_name`、`platform`、`app_version`、`device_token_hash` UNIQUE(length=64)、`refresh_token_hash` UNIQUE(length=64)、`token_issued_at`、`last_seen_at`、`revoked_at` |
| `relations` | `relation_id` PK、`account_lo/account_hi`（字典序 + UNIQUE + `CHECK lo<hi`）、`requested_by`、`status`、时间戳 |
| `relation_invites` | `invite_id` PK、`inviter_account_id` FK、`code_hash` UNIQUE、`expires_at`、`used_at`、`created_at` |
| `presence_snapshots` | `account_id` **单列 PK**（每账号一行）、`character_id`、`online`、`action`（12 枚举 CHECK）、`energy/mood/bond/focus`（0–5 CHECK）、`sleep_mode`（null/manual/idle CHECK）、`status_text`（length ≤40 CHECK）、`updated_at`、`seq` |
| `rtc_sessions` | `session_id` PK、`relation_id` FK、`initiator/peer`、`transport`（p2p/relay）、`state`、`created_at`、`expires_at`、`closed_at` |
| `rtc_signals` | `id` PK、`session_id` FK、`from_account` FK、`kind`（offer/answer/ice/bye）、`payload`、`payload_bytes`、`seq`、`created_at`、`expires_at`、`consumed_at`；`CHECK expires_at = created_at + 120`；按 kind 分档字节 CHECK（SDP ≤8192、ICE ≤2048、bye ≤2048） |
| `reminder_configs` | `reminder_id` PK、`account_id` FK、`kind`（water/off_work/stand_up）、`local_time` GLOB、`repeat_rule`、`enabled`、`quiet_hours_start/end`、`timezone`、`snooze_minutes IN (5,10,15)`、`snooze_max 0–3`、`updated_at` |

索引：`idx_devices_account`、`idx_relations_lo`、`idx_relations_hi`、`idx_relation_invites_inviter`、`idx_presence_updated`、`idx_rtc_sessions_relation`、`idx_rtc_sessions_peer`、`idx_rtc_signals_session`、`idx_rtc_signals_expires`、`idx_reminder_configs_account`。

**禁表/禁列**：没有 `groups/group_members/group_messages/chats/messages` 等群聊或聊天表；没有任何存聊天正文、剪贴板、通知正文、待办标题、窗口标题、文件路径的列。测试 `tests/schema.test.ts` 会逐列断言。

## 6. 配额与限流

| 项目 | 数值 | 占 Cloudflare Free |
| --- | --- | --- |
| 20 账号 × 60s 轮询 | 28,800 次/天 | — |
| 读 + 写请求 | 57,600 req/天 | 0.576（上限 100,000） |
| D1 写 | 28,800 行/天 | 0.288（上限 100,000） |
| 40 账号（越界告警） | 115,200 req/天 | **超限**，`fitsFreeTier=false` |

限流参数（`RATE_LIMITS`）：presence PUT 1 次/5s；signal POST 1 次/2s；GET 10 次/分钟/设备；注册与邀请 5 次/10 分钟/IP；RTC 会话创建 10 次/分钟/IP；每关系 1 个 active session；邀请码 5 次/10 分钟/账号。

## 7. 连接策略与状态机

```text
idle --open_panel--> signaling --session_created--> signaling
signaling/connecting --answer_received--> connecting --p2p_open--> p2p
signaling/connecting --ice_timeout(8s)--> relay
p2p --heartbeat_missed>=3--> reconnecting --p2p_open--> p2p
reconnecting --restart_ice_failed--> relay
relay --relay_retry(5min)--> signaling
any --bye--> idle
any --network_offline--> offline --network_online--> signaling
非 offline --relay_only--> relay；offline 下 relay_only 不唤醒
```

- `CONNECTION_POLICY`：`iceTimeoutMs=8000`、`signalPollMs=1000`、`p2pHeartbeatMs=10000`、`missedHeartbeatsBeforeReconnect=3`、`relayPollSeconds=60`、`relayRetryP2pMs=300000`、`offlineAfterSeconds=90`。
- `decideTransport` 是 8 秒判定的投影：7,999ms = pending，8,000ms = relay；WebRTC 不可用或「仅中转」立即 relay。

## 8. 单元测试与类型检查（实跑）

```powershell
cd E:\Maltese\Maltese\t31-m0-cf-webrtc-spike\relation-worker
& E:\node.js\node.exe scripts\run-tests.mjs        # Node 26.13.1，自动挑选支持 TS strip 的 node
& .\node_modules\.bin\tsc.cmd -p tsconfig.json     # 类型检查
```

- 结果：**84/84 通过，0 失败**（约 200–560ms，随机器负载波动）；`tsc` **0 error**（`TYPECHECK_OK`）。
- 覆盖：`/health` 200 与常量、405/404/501、`PUT /v1/presence` 合法/未知字段/敏感字段/超 16KB/非法 JSON、`POST /v1/rtc/sessions/:id/signals` 的 SDP 超限 413/session id 校验/bye 501、预算 20 与 40 账号、策略常量、8 秒边界、`reduceTransportState` 全迁移、`PetPresence` 三模式正负例、12 动作枚举、`status_text` 清洗/截断/空值、DataChannel 四类消息、D1 schema 8 表/10 索引/禁表禁列/CHECK、信令白名单与 TTL、spike 镜像 parity。
- 测试中使用 `node:test`，不需要网络，不登录 Cloudflare。

## 9. WebRTC spike 实测（无头 Edge / Chrome，真实运行）

Harness：`spike/run-spike.mjs`（本地 HTTP server + 无头浏览器 + `POST /__results` 回传），页面：`spike/index.html` + `spike/spike.js`。

```powershell
$env:MALTESE_T31_TARGET='F:\temp\maltese-t31-m0-target'
& E:\node.js\node.exe spike\run-spike.mjs --browser edge   --out spike\results\edge-2026-12-04.json
& E:\node.js\node.exe spike\run-spike.mjs --browser chrome --out spike\results\chrome-2026-12-04.json
```

| 检查 | Edge 158.0.4370.45（`--headless=new`） | Chrome 158.0.8127.91（`--headless=new`） |
| --- | --- | --- |
| loopback DataChannel 建连 + PetPresence 收发 + pong 回程 | 通过，RTT 21.3ms，173B | 通过，RTT 22.0ms，173B |
| `stun:stun.cloudflare.com:3478` 收集 `srflx` | 成功，gather 544.1ms（首个 srflx 543.7ms） | 成功，535.3ms（534.9ms） |
| `stun:stun.l.google.com:19302` 收集 `srflx` | 成功，503.8ms（503.5ms） | 成功，644.1ms（643.8ms） |
| `stun:global.stun.twilio.com:3478` 收集 `srflx` | 成功，680.7ms（680.4ms） | 成功，897.2ms（896.8ms） |
| STUN 全失败（TEST-NET 不可达）→ 8s 回退 relay | 通过，8030.5ms 进入 `relay` | 通过，8018.1ms 进入 `relay` |
| WebRTC 禁用（`RTCPeerConnection/RTCDataChannel` 置空）→ 回退 | 通过，0ms 进入 `relay` | 通过，0ms 进入 `relay` |
| 总计 | **6/6**，总耗时 9,796.5ms | **6/6**，总耗时 10,132ms |

补充事实：

- loopback 不需要摄像头/麦克风权限；实测 candidate 交换为 1/1（host），`iceConnectionState=connected/connected`。
- 回退检查使用与 `src/policy.ts` 同语义的状态机：`idle →(open_panel) signaling →(8s ice_timeout) relay`，`relayAt` 落在 8,000–9,000ms 窗口内。
- **隐私**：结果 JSON 只记录 candidate 类型计数、耗时和检查结论；不含任何 IP、SDP、ICE candidate 原文（已用正则复核，唯一 IP-like 字符串只是浏览器 UA 版本号）。
- 首轮曾出现 loopback 超时：根因是验证脚本在 SDP 交换时未互通 trickle candidate，且回程 pong 未挂在发送端 `onmessage`；修复后两端 6/6 通过。该修复只涉及 `spike/`，不涉及主应用。

## 10. Wrangler 本地验证（如实记录，未跑通）

### 10.1 `wrangler whoami`（只读）

```text
 ⛅️ wrangler 4.171.0
Getting User settings...
You are not authenticated. Please run `wrangler login`.
To deploy without logging in, run a command like `wrangler deploy --temporary`...
```

结论：本机**未登录 Cloudflare**；没有自行注册、没有索要 token、没有读取任何密钥。

### 10.2 本地 D1 migration / `wrangler dev`（失败）

尝试命令（Node 26.13.1，wrangler 4.171.0）：

```powershell
wrangler d1 migrations apply maltese-relation --local --persist-to <dir> -y
wrangler dev --local --port 8799
```

实际错误（核心两段）：

```text
kj/filesystem-disk-win32.c++:744: failed: CreateDirectory: #5 拒绝访问。; path = miniflare-email-store
...
workerd/util/sqlite.c++:918: failed: SQLite failed;
dbErrorMessage(prepareResult, db) = no such table: _cf_ALARM: SQLITE_ERROR
X [ERROR] The Workers runtime failed to start.
```

定位过程：

1. F: 盘上 `esbuild.exe` / `workerd.exe` 写文件被拒绝（`Failed to write to output file ... Access is denied`），同进程 Node 写同一路径正常；本机装有腾讯电脑管家（`ClawFlt` / `ahflt` / `AliPaladin` 过滤驱动），判断为第三方安全软件对 F: 的写入拦截。随后把 `TEMP/TMP/XDG_CONFIG_HOME` 全部指向 `E:\...\relation-worker\.tmp-wrangler`（E: 盘、非 C:），`CreateDirectory` 错误消失。
2. 换到 E: 临时目录后仍固定报 `no such table: _cf_ALARM`；最小 Worker（无 D1 binding、无自定义代码）同样失败，确认不是本项目 schema 或路由的问题，而是本机 workerd 2026-12-01 本地 SQLite Durable Object 无法初始化（疑似与上述安全软件过滤驱动组合有关）。

### 10.3 schema 的替代验证（通过）

用 Python 3.10 自带 SQLite 3.40.1 对 `migrations/0001_init.sql` 做 `executescript`（内存库）：

```text
SQLITE_APPLY_OK
TABLES: accounts,devices,presence_snapshots,relation_invites,relations,reminder_configs,rtc_sessions,rtc_signals
INDEXES: idx_devices_account,idx_presence_updated,idx_relation_invites_inviter,
         idx_relations_hi,idx_relations_lo,idx_reminder_configs_account,
         idx_rtc_sessions_peer,idx_rtc_sessions_relation,
         idx_rtc_signals_expires,idx_rtc_signals_session
SQLITE_VERSION: 3.40.1
```

说明：这证明 migration SQL 在标准 SQLite（D1 同源引擎）上可执行、表/索引数量与预期一致；但**不能**替代 D1 的真实 `migrations apply` 与 `wrangler dev` 端到端验证。

### 10.4 远端部署唯一前置

1. 登录 Cloudflare：`wrangler login`（或提供 `CLOUDFLARE_API_TOKEN` 环境变量，M0 未读取、未打印）。
2. 创建 D1 数据库 `maltese-relation`，把 `wrangler.toml` 中占位 `database_id = "00000000-0000-0000-0000-000000000000"` 替换为真实 ID。
3. 执行 `wrangler d1 migrations apply maltese-relation --remote` 与 `wrangler deploy`。

## 11. 与参考文档的偏离（需 QA / Review 注意）

| # | 偏离 | 原因与处理 |
| --- | --- | --- |
| 1 | 文档 §3.4 示例 `sleep_mode: false`，实现只接受 `null / "manual" / "idle"`，布尔值 400 | 按字段语义（睡眠模式是枚举，不是开关）判断示例为笔误；已在测试中固化，M2 前需产品确认 |
| 2 | `rtc_signals` 增加 `payload_bytes` 列 | 文档列示例未列该列；加它是为了把 SDP ≤8KB / ICE ≤2KB / bye ≤2KB 落成 D1 CHECK，属 M0 additive，不影响 API |
| 3 | `presence_snapshots` 采用 `account_id` 单列主键（每账号一行） | 多设备多行会让 20 账号预算翻倍并击穿 2.88 万写/天；选择「最后写入覆盖」，多设备一致性由客户端 seq 处理，M2 验收需确认 |
| 4 | `GET /v1/presence/:relation_id` 采用路径参数，而非 query 上的 peer 参数 | 与 `relation_id` 的归属校验天然绑定，减少越权面；签名与文档语义一致 |
| 5 | 参考文档 `docs/research-t31-cf-workers-webrtc-delta.md` 与 `docs/research-relationship-plugin.md` 在 `E:\Maltese` 主工作树中**未被 git 跟踪**，不在本隔离工作树内 | 本次只读核对契约/表名，未复制、未修改；M1 开始前建议把两份文档纳入版本库，避免后续实现者拿不到权威口径 |

## 12. M1 / M2 / M3 可独立验收的切分接口

| 阶段 | 范围 | 独立验收标准（不含下一阶段内容） |
| --- | --- | --- |
| **M1** | Auth + Relations（6 条端点） | 邀请码注册 → 拿到双 token；refresh 换新 device_token；D1 仅存 SHA-256；邀请码一次性/10 分钟/5 次限流/重放 409；accept 后 `GET /relations` 返回 peer；DELETE 后立即 403；无任何群聊端点 |
| **M2** | Presence + RTC（6 条端点）+ 客户端 DataChannel | 两个客户端 60s 内看到对方小狗状态；90s 无心跳判离线；`status_text` 40 字清洗与敏感字段 400；P2P 优先、8s 回退 relay、仅中转开关、IP 披露弹窗；SDP/ICE/总请求 413；每关系 1 active session；答案走 `kind:"answer"` 信号 |
| **M3** | Reminders（3 条端点）+ 客户端托盘/应用内提醒 | 配置 CRUD；`water/off_work/stand_up`、`daily/weekdays`、DND、snooze 5/10/15 且最多 3 次；服务端无 cron/queue；`ScheduledToastNotification` 仅作为 M3 独立探索项，不阻塞 2.0.9 |

质量门禁按既定顺序：开发 → `bot:maltese-qa`（功能与测试验收）→ `bot:maltese-review`（仅整体框架审查）。

## 13. 未完成 / 风险

- **Wrangler 本地端到端未跑通**：`whoami` 未登录是远端前置；本地 `d1 migrations apply` / `wrangler dev` 受本机 workerd 运行时阻塞（§10.2）。M0 不擅自登录或申请 token。
- **未实现**：M0 只落地 `GET /health` 与两条「校验后 501」路由（presence、signals）；鉴权、D1 读写、限流执行器、真实信令存取均属 M1/M2。
- **20 账号上限**：当前只冻结常量与预算函数，D1 没有数据库级硬上限；M1 必须在注册路径做应用层拒绝。
- **STUN 结果**：单网络、单日快照（Edge 503–681ms、Chrome 535–897ms）；不同 NAT/运营商需在 M2 复测，对称 NAT 仍会回退 relay。
- **`sleep_mode` 笔误确认**与 **presence 单行主键**需 QA/产品在 M2 前明确，否则会影响客户端 DTO 与多设备策略。
- **文档未入版本库**：两份研究文档仍未跟踪，M1 开工前建议入库。

## 14. 复现命令清单

```powershell
# 1) 单元测试 + 类型检查
cd E:\Maltese\Maltese\t31-m0-cf-webrtc-spike\relation-worker
& E:\node.js\node.exe scripts\run-tests.mjs
& .\node_modules\.bin\tsc.cmd -p tsconfig.json

# 2) WebRTC spike（无头 Edge / Chrome）
$env:MALTESE_T31_TARGET='F:\temp\maltese-t31-m0-target'
& E:\node.js\node.exe spike\run-spike.mjs --browser edge   --out spike\results\edge-2026-12-04.json
& E:\node.js\node.exe spike\run-spike.mjs --browser chrome --out spike\results\chrome-2026-12-04.json

# 3) Wrangler（只读/本地；本机受 workerd 限制，见 §10）
$env:PATH="E:\node.js;$env:PATH"
& .\node_modules\.bin\wrangler.cmd whoami
& .\node_modules\.bin\wrangler.cmd d1 migrations apply maltese-relation --local -y

# 4) 标准 SQLite 校验 migration
& 'C:\Users\Administrator\AppData\Local\Programs\Python\Python310\python.exe' `
  'F:\temp\maltese-t31-m0-target\diag\validate_sql.py'
```

## 15. 安全与隐私自查

- 本报告与 spike JSON 不含任何 IP、SDP、ICE 原文、token、设备密钥或用户隐私数据。
- D1 schema 与 DTO 均不含聊天/剪贴板/通知/待办/窗口/路径正文；DataChannel 只传状态枚举与 0–5 的 vitals。
- 未创建付费资源、未登录 Cloudflare、未读取本机凭据；所有临时文件与 npm 缓存位于 `F:\temp\maltese-t31-m0-cache` / `F:\temp\maltese-t31-m0-target`，Wrangler 临时目录位于 `relation-worker\.tmp-wrangler`（提交前已清理）。
- 未改版本号（根 `package.json` 仍为 `2.0.8`），未 push/merge/tag/Release。
