# T-31 增量预研：Cloudflare Workers 免费信令/中转 + WebRTC P2P 兜底

> 文档状态：增量预研完成，供总经理汇总 2.0.9 接口契约与里程碑  
> 核查时间：2026-12-04 10:14–10:42（北京时间，CST）  
> 基线：默认发版分支 `release` 的 `e8d3eac`（当前 HEAD `ded0cef` 仅多一条 T-32 文档提交，代码无差异）  
> 范围：2.0.9 核心闭环（账号 + 1:1 关系 + 对方小狗状态 + 个人本地优先提醒；**不含群聊**）  
> 红线：只新增本文档；未改业务代码/版本号、未建云资源、未 push/tag/发版、未启动 `E:\Maltese2`。

---

## 0. 结论摘要

1. **信令用 Cloudflare Workers + D1 的短轮询，不用 WebSocket/Durable Objects。** 2.0.9 只需配对、offer/answer/ICE、在线心跳和 `PetPresence` 中转；20 账号内测按 60 秒状态轮询 + 建连期 1 秒信令轮询，估算 <7 万请求/天，低于 Workers Free 10 万/天。D1 只存关系、状态快照和 120 秒 TTL 的 SDP/ICE，不存聊天/剪贴板/通知正文。
2. **P2P 用 WebRTC DataChannel，只传状态，不传聊天。** Tauri 2 的 Windows WebView2 是 Chromium 内核，支持 `RTCPeerConnection`/`RTCDataChannel`；DataChannel 不需要摄像头/麦克风权限。首版只配 Cloudflare/Google/Twilio 公共 STUN，**不买 TURN**；对称 NAT/CGNAT/UDP 被封时自动回退 Workers 状态中转，UI 显示“直连/中转”。
3. **IP 暴露是首版最大隐私决策。** P2P 直连时对方可能看到你的公网 IP，STUN 服务商也会看到；必须弹窗披露并提供“仅中转”开关。若老板不接受任何 IP 暴露，2.0.9 只能默认“仅中转”，WebRTC 仅作实验室能力。
4. **2.0.9 里程碑 M0–M3，单人约 3–4 周。** M0 免费层/WebRTC spike；M1 账号/配对/关系；M2 状态中转 + P2P + 自动降级；M3 本地提醒 + 配置同步 + 20 账号配额验收。`src/App.tsx` 只加入口、净增 ≤0；每个新模块 ≤900 行；不做群聊、不做服务端定时/推送。

---

## 1. 既有结论与增量边界

已有 `docs/research-relationship-plugin.md` 已覆盖：邀请制、1:1 关系、状态白名单、个人提醒本地优先、群聊二期。  
已有 `docs/research-t31-free-server-and-linedogpet.md` 已覆盖：三丰云免费不可用、LineDogPet 无服务端、Cloudflare Workers + D1 的免费额度。  
**本文只补三件事：**

1. Workers 免费层如何做**信令 + 状态中转**（配对、auth、SDP/ICE、心跳、限流、配额）。
2. WebRTC DataChannel 如何在 **Tauri WebView2** 落地，以及**无 TURN 时**的自动降级状态机与 IP 隐私。
3. 基于 `release e8d3eac` 的 **M0–M3 最小模块边界/验收**，以及老板尚未拍板的最小决策。

---

## 2. Cloudflare Workers + D1/KV 免费层信令与状态中转

### 2.1 免费额度（2026-12-04 快照）

| 项 | Free 额度 | 本项目用法 |
| --- | --- | --- |
| Workers 请求 | 100,000/天；10ms CPU/请求 | 信令轮询 + 状态中转 + auth |
| D1 行读/写 | 5,000,000 读/天；100,000 写/天 | 关系、状态快照、SDP/ICE、邀请码 |
| D1 存储 | 500MB/库；5GB/账户；10 库 | 20 账号远低于 |
| KV | 100,000 读/天；1,000 写/天；1GB | 只放 STUN 列表/feature flag 缓存；**不用于信令写** |
| Durable Objects | 100,000 请求/天；13,000 GB-s/天 | 2.0.9 不用；避免常连 duration |
| STUN | Cloudflare `stun.cloudflare.com:3478` 免费 | 只用 STUN；TURN 付费不买 |
| 中国网络 | 免费版走全球网络；中国网络需 Enterprise + ICP | 大陆测试后再定；P2P 可绕过中转延迟 |

> 关键取舍：**信令用 HTTP 短轮询，不用 WebSocket/DO**。建连期 1 秒轮询、连上即停；比常连 WS 更省配额、更少故障面。

### 2.2 配对码与鉴权

```text
POST /v1/auth/register       { invite_code, device_name, recovery_code_hash? } -> { account_id, device_token, refresh_token }
POST /v1/auth/refresh        { refresh_token } -> { device_token }
POST /v1/relations/invite    {} -> { code, expires_at }        // 8 位，10 分钟，一次性
POST /v1/relations/accept    { code } -> { relation_id, peer }
GET  /v1/relations           -> [ { relation_id, peer, status } ]
DELETE /v1/relations/{id}    -> revoke
```

- `invite_code` 哈希存 D1；一次性、10 分钟过期、每账号每 10 分钟最多 5 次；重放 409。
- `device_token` 为 256-bit 随机值，D1 只存 SHA-256；Tauri 已有 `keyring 4.2`，存 Windows Credential Manager，不落 localStorage。
- 所有关系接口校验 `relation_id` 成员；跨关系 403；解绑立即 403。
- 账号找回首版用恢复码；不收集手机号/邮箱，避免额外合规面。

### 2.3 信令交换（offer/answer/ICE）

```text
POST /v1/rtc/sessions                 { relation_id } -> { session_id, ice_servers, expires_at }
POST /v1/rtc/sessions/{id}/signals    { kind: offer|answer|ice|bye, seq, payload }
GET  /v1/rtc/sessions/{id}/signals?since_seq=... -> { signals: [...] }
POST /v1/rtc/sessions/{id}/close
```

- `ice_servers` 仅返回 STUN：`stun:stun.cloudflare.com:3478`、`stun:stun.l.google.com:19302`、`stun:global.stun.twilio.com:3478`；**不返回 TURN**。
- `payload` 上限：SDP 8KB；单个 ICE candidate 2KB；总请求 16KB；超限 413。
- `seq` 单调；`signal_id` 幂等；`expires_at` 120 秒；GET 后标记 consumed，lazy delete；不写日志正文。
- D1 表：`rtc_sessions`、`rtc_signals(id, session_id, from_account, kind, seq, payload, created_at, expires_at, consumed_at)`；只允许关系双方读写。
- 建连期客户端 1 秒轮询；`connected`/`failed` 后停止；重连才重新建 session。
- 禁止把 SDP/ICE 写进 `audit_events` 或 Workers 日志；只记 `session_id/kind/结果码`。

### 2.4 `PetPresence` 白名单 DTO 与状态中转

```text
PUT /v1/presence   { relation_id, seq, online, action, energy_level, mood_level,
                     bond_level, focus_level, sleep_mode, status_text? }
GET /v1/presence/{relation_id}?since_seq=... -> { peer, seq, updated_at, ... }
```

- 字段与既有文档一致：`account_id/display_name/character_id/online/action/vitals(0–5 级)/sleep_mode/status_text?/updated_at/seq`。
- **绝不传**：AI 私聊、待办标题、剪贴板、通知正文、窗口几何、文件路径、模型 Key。
- 服务端只存最新快照；不存历史；离线由 `updated_at` + 90 秒判定。
- `status_text` ≤40 字，去 HTML/控制字符；未知字段 400。
- P2P 直连时状态走 DataChannel；同时每 60 秒向 Worker 写一次心跳快照，保证离线方/多设备可见。

### 2.5 请求预算（≤20 账号）

| 场景 | 估算 | 结论 |
| --- | --- | --- |
| 20 账号，60 秒 GET+PUT 各一次 | 20×1440×2 = 57,600/天 | 约 58% 配额 |
| 30 账号，60 秒 | 86,400/天 | 约 86%，接近上限 |
| 50 账号，60 秒 | 144,000/天 | 超限；需 120 秒 |
| 50 账号，120 秒 | 72,000/天 | 约 72% |
| 建连信令 | 每对约 20–40 次请求；20 账号 <2,000/天 | 可忽略 |
| D1 写 | 20×1440 = 28,800/天；信令 <5,000 | <100k，约 3 倍余量 |

**结论：2.0.9 beta 建议 ≤20 账号、60 秒轮询；30 账号需监控；50 账号需 120 秒或仅前台轮询。**

### 2.6 限流策略

- 每设备：状态 PUT 1 次/5 秒；信令 POST 1 次/2 秒；GET 10 次/分钟；超限 429 + `Retry-After`。
- 每 IP：注册/邀请 5 次/10 分钟；信令 session 10 次/分钟。
- 每关系：同时最多 1 个 active RTC session；新 session 关闭旧 session。
- 客户端指数退避 1s→2s→4s→…→60s，带 jitter；429/5xx 不弹窗风暴。
- D1 写入用 `batch()` 合并；状态只在变化/心跳写，不每次轮询都写。

---

## 3. WebRTC DataChannel P2P + 自动降级中转

### 3.1 Tauri WebView2 兼容性

- 现状：Tauri 2，Windows 10/11，WebView2（Chromium 内核）；`src-tauri/tauri.conf.json` 当前 `security.csp = null`，不阻塞 Workers/STUN。
- `RTCPeerConnection`、`RTCDataChannel`、`createOffer/Answer`、`addIceCandidate` 可用；**DataChannel 不需要摄像头/麦克风权限**，不会触发 WebView2 媒体授权。
- 需在 M0 实测：`typeof RTCPeerConnection`、DataChannel loopback、ICE candidate 收集、`iceConnectionState` 超时；若企业策略禁用 WebRTC，直接进“仅中转”。
- CSP 现在为 null；2.0.10 建议收敛为 `connect-src 'self' https://<worker-domain>`，STUN 不受 CSP 管；不要长期保持 null。

### 3.2 公共 STUN 选择（不买 TURN）

| 优先级 | STUN | 说明 |
| --- | --- | --- |
| 1 | `stun:stun.cloudflare.com:3478` | Cloudflare 全球 anycast；**不含中国网络**，大陆可能不稳 |
| 2 | `stun:stun.l.google.com:19302` | 公共、常用；大陆可能被阻断 |
| 3 | `stun:global.stun.twilio.com:3478` | 备用；Twilio 有区域限制/无 SLA |

- 不配置 TURN：Cloudflare TURN 为 `$0.05/GB` 出站，且不在免费层；首版不采购。
- 无 TURN 意味着**对称 NAT、CGNAT、UDP 被封**时 P2P 大概率失败；必须自动回退 Workers 状态中转。
- STUN 只用于发现公网映射；不中继任何状态/聊天；P2P 失败不影响关系面板可用。

### 3.3 自动降级状态机

```text
idle -> signaling -> connecting -> p2p -> relay -> reconnecting -> offline
```

| 状态 | 触发 | 行为 | UI |
| --- | --- | --- | --- |
| idle | 未打开关系面板 | 不建连；只保留本地缓存 | 不显示 |
| signaling | 打开面板/重连 | 建 RTC session；1 秒轮询 offer/answer/ICE；8 秒超时 | “连接中” |
| connecting | 收到 answer/ICE | `RTCPeerConnection` ICE；8 秒超时 | “连接中” |
| p2p | DataChannel open | 10 秒心跳；状态变化即时发；每 60 秒 Worker 心跳 | “直连” |
| relay | P2P 失败/关闭 | 30–60 秒 GET/PUT；不做 ICE | “中转（≤60s）” |
| reconnecting | DataChannel 3 次心跳丢失/网络切换 | 先 `restartIce()` 一次；失败进 relay；5 分钟后重试 P2P | “重连中” |
| offline | 无网络/401 | 本地缓存；指数退避；不阻塞 App | “离线” |

**切换时序（关键）：**

1. 打开面板：**先 GET 中转快照并渲染**，同时并行启动 P2P；P2P 不能阻塞 UI。
2. P2P 8 秒内未 `connected`：立即切 relay；不反复弹窗。
3. P2P `connected`：状态走 DataChannel；Worker 心跳仅用于离线方/多设备，不用于实时 UI。
4. DataChannel `closing/closed`：3 次 10 秒心跳丢失 → `restartIce()` 一次 → 仍失败 → relay；5 分钟后后台重试 P2P。
5. 网络切换/休眠唤醒：`online`/`visibilitychange` 触发重连；relay 先保底。
6. 应用后台：WebView2 可能挂起 P2P；relay 心跳继续；回前台重连。
7. 收到 `bye`/解绑：关闭 PC/DataChannel/session；清缓存。

### 3.4 DataChannel 消息协议

```json
{"t":"presence","seq":123,"online":true,"action":"idle","vitals":{"energy":3,"mood":4,"bond":2,"focus":3},"sleep_mode":false,"status_text":"在写代码","ts":1796352000}
{"t":"ping","ts":...}
{"t":"pong","ts":...}
{"t":"bye"}
```

- 只允许 `presence/ping/pong/bye`；未知 `t` 丢弃；单条 ≤2KB；不做聊天/文件/剪贴板。
- `seq` 旧包丢弃；`presence` 字段白名单校验；不合法直接关闭 DataChannel 并回退 relay。
- DTLS 由 WebRTC 自动加密；信令走 HTTPS；中转状态在 D1 明文（平台加密），不做 E2EE（无聊天）。

### 3.5 IP 暴露与隐私披露

- P2P 直连时，对方可通过 ICE candidate 看到你的**公网 IP**；STUN 服务商也会看到；Cloudflare 信令日志会看到连接 IP。
- WebView2 可能用 mDNS 隐藏本地 IP，但**不能假设**；公网 IP 仍可能暴露。
- 首版必须：
  1. 首次开启关系插件时弹窗披露“直连可能暴露公网 IP”；
  2. 设置里提供“仅中转（不发起 P2P）”开关；
  3. 关系面板显示“直连/中转”状态；
  4. 隐私政策写明 STUN/Cloudflare/对端可见范围；
  5. 不面向公开陌生人，只邀请制好友。
- 若老板要求“零 IP 暴露”，默认“仅中转”，WebRTC 作为实验室开关，不进入 2.0.9 默认路径。

---

## 4. 2.0.9 最小模块边界与 M0–M3 里程碑（基于 `release e8d3eac`）

### 4.1 基线事实

- `release` 目标 `e8d3eac`（2026-12-03 22:36，“T-31 服务端方案改为 Cloudflare Workers + WebRTC P2P”）；当前 HEAD `ded0cef` 仅多一条 T-32 文档，代码无差异。
- `package.json` 版本 `2.0.8`；`src/App.tsx` 8461 行；Tauri 2；`keyring 4.2` 已在 `src-tauri/Cargo.toml`；`tauri.conf.json` `csp=null`。
- 本轮不改任何代码；以下为未来实施落点。

### 4.2 模块边界

| 层 | 新增/改动 | 约束 |
| --- | --- | --- |
| 服务端 | `relation-worker/` 独立目录：`src/index.ts`、`auth.ts`、`relations.ts`、`presence.ts`、`signaling.ts`、`rateLimit.ts`、`migrations/0001_init.sql`、`wrangler.toml` | 不塞进 Tauri crate；不引 Axum/Axum 二进制 |
| 前端 | `src/relation/`：`api.ts`、`auth.ts`、`pairing.ts`、`presence.ts`、`rtc.ts`、`signal.ts`、`fallback.ts`、`flags.ts` | 每个 ≤900 行；纯 TS，不写进 App.tsx |
| UI | `src/RelationPanel.tsx`、`RelationSettings.tsx`、`ReminderSettings.tsx` | 每个 ≤900 行；不新建常驻 DogSlot 窗口 |
| App | `src/App.tsx` 只加入口/设置入口 | 净增 ≤0；若必须加行，先抽离等量旧代码 |
| Tauri | `src-tauri/src/relation_secret.rs`（keyring 读写，约 100 行）；`relation_reminders.rs`（Windows toast/托盘，M3 spike） | 不改窗口几何；不改 `petLinkBus`/`PET_LINK_ENABLED` |
| 提醒 | 前端配置 + Rust 本地调度/Toast；Worker 只存 `reminder_configs` JSON | 不做服务端 cron；不做群组提醒 |
| 群聊 | 不建表、不写接口、不做 UI | 2.0.9 明确不含 |

### 4.3 M0–M3

| 里程碑 | 工期 | 交付 | 正向验收 | 负向验收 |
| --- | --- | --- | --- | --- |
| M0 免费层/WebRTC spike | 2–3 天 | `docs/t31-m0-spike.md`；Worker `/health`；D1 schema；WebView2 DataChannel loopback | Worker 200；D1 建表；两 WebView2 实例 DataChannel 通；STUN 收到 candidate | WebRTC 被策略禁用/STUN 全超时 → 记录并默认 relay |
| M1 账号/配对/关系 | 4–6 天 | `relation-worker` auth/relations；`src/relation/auth.ts`、`pairing.ts`；`RelationPanel` 骨架 | 邀请码一次性；设备 token；解绑立即 403；跨关系 403 | 重放/过期/非本人/跨关系 → 失败 |
| M2 状态中转 + P2P + 降级 | 5–7 天 | `presence.ts`、`rtc.ts`、`signal.ts`、`fallback.ts`；`RelationPanel` 状态卡 | P2P 5 秒内可见；失败 60 秒内 relay；UI 显示直连/中转；断网重连 | 对称 NAT/UDP 封/心跳丢失 → 自动 relay，不卡 UI |
| M3 提醒 + 配额 + beta | 3–5 天 | `ReminderSettings`、`relation_reminders.rs`、feature flag、export/delete | 喝水/起立/下班本地触发；配置同步；20 账号 24h <100k 请求/<100k D1 写 | 应用退出不提醒 → 明确提示或托盘；配额超限 → 友好降级 |

**总工期：** 单人有经验约 **3–4 周**；M1/M2 可并行压到 2.5–3 周。  
**建议给 P1 Kimi 的低成本包：** M1 的 auth/pairing/relations、M2 的 signal/presence/fallback、M3 的 reminder config；UI/压测由主程收口。

### 4.4 提醒边界

- 个人提醒**本地调度**：桌面端 Rust `relation_reminders.rs` 用 Windows Toast/托盘；手机端系统本地通知（T-21 后续）。
- 现有 `windows` crate 的 `UI_Notifications_Management` 只覆盖通知读取；发送 Toast 可能需补 `UI_Notifications` feature，M3 spike 先验证，不可行则托盘 + 应用内提醒。
- Worker 只存 `reminder_configs`（时间、时区、DND、snooze），不跑 cron、不发推送。
- 应用退出时：2.0.9 先做“托盘常驻 + 提示”；Windows `ScheduledToastNotification` 若 M3 spike 可行再加；否则明确“退出应用不保证提醒”。
- 时区/DST 用 IANA；DND `silence/delay`；snooze 5/10/15 分钟，最多 3 次。

### 4.5 验收标准（汇总）

**正向：**

- [ ] 两账号邀请码配对；A 在 P2P 5 秒/中转 60 秒内看到 B 状态；解绑立即不可见。
- [ ] P2P 成功显示“直连”；对称 NAT/UDP 封自动显示“中转”；不阻塞 App。
- [ ] DataChannel 只传 `PetPresence` 白名单；无聊天/剪贴板/通知正文字段。
- [ ] 20 账号 60 秒 24h：Workers <100k/天；D1 写 <100k/天。
- [ ] 本地提醒触发；配置可同步；DND/贪睡生效。
- [ ] 关闭 feature flag 后 App 正常；`App.tsx` 净增 ≤0；模块 ≤900 行。

**负向：**

- [ ] 邀请码重放/过期/跨关系 → 403/409；token 撤销 → 401。
- [ ] SDP/ICE 超长、未知 `t`、旧 `seq` → 400/丢弃，不崩。
- [ ] STUN 全失败/WebRTC 禁用 → relay；不反复弹窗。
- [ ] 429/5xx/D1 超限 → 退避 + 友好提示。
- [ ] 应用退出/睡眠 → 提醒行为与产品说明一致，不虚假承诺。

---

## 5. 老板审批待决项（仅列未拍板的最小必要项）

| 编号 | 决策 | 选项 | 建议 |
| --- | --- | --- | --- |
| **A1** | P2P 直连的 IP 暴露是否可接受 | A. 默认直连 + 明确披露 + “仅中转”开关（推荐）<br>B. 默认仅中转，WebRTC 仅实验室开关<br>C. 不接受任何 P2P，2.0.9 去掉 WebRTC | **A**：邀请制好友 + 首次弹窗披露；不公开陌生人。若老板要求零暴露，选 B。 |
| **A2** | 2.0.9 关系插件发布范围 | A. 内部邀请制 beta ≤20 账号（推荐）<br>B. 小范围朋友 beta ≤50（120 秒轮询/仅前台）<br>C. 随 2.0.9 公开给所有用户 | **A**：免费层 100k/天只够 ≤20–30；公开需付费/扩容，且 IP 披露/合规压力更大。 |
| **A3** | 应用退出后的提醒行为 | A. 托盘常驻 + 应用内提醒（推荐，2.0.9）<br>B. Windows ScheduledToast/系统计划任务（M3 spike）<br>C. 明确“退出应用不保证提醒” | **A**，M3 再评估 B；不把服务端 cron 拉回来。 |

> 已拍板不再重复：云商（Cloudflare Workers）、群聊（2.0.9 不含）、付费 VPS/TURN（不买）。  
> 账号找回（恢复码 vs 邮箱）可在接口契约阶段定，不阻塞 M0–M3；首版建议恢复码。

---

## 6. 参考与来源

- Cloudflare Workers limits：`https://developers.cloudflare.com/workers/platform/limits/`
- Cloudflare Workers pricing（KV 免费额度）：`https://developers.cloudflare.com/workers/platform/pricing/`
- Cloudflare D1 pricing：`https://developers.cloudflare.com/d1/platform/pricing/`
- Cloudflare Durable Objects pricing：`https://developers.cloudflare.com/durable-objects/platform/pricing/`
- Cloudflare Realtime TURN/STUN（STUN 免费、TURN $0.05/GB、China Network 例外）：`https://developers.cloudflare.com/realtime/turn/`
- Cloudflare China Network（Enterprise + ICP）：`https://developers.cloudflare.com/china-network/`
- Microsoft WebView2（Chromium 渲染内核）：`https://learn.microsoft.com/en-us/microsoft-edge/webview2/`
- Twilio STUN `global.stun.twilio.com:3478`：`https://www.twilio.com/docs/stun-turn`
- 仓库基线：`docs/research-relationship-plugin.md`、`docs/research-t31-free-server-and-linedogpet.md`、`src/App.tsx`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`

---

**文档结束。**
