# T-31-M2 Presence + RTC 信令 + P2P/Workers 中转

- 基线：`7f31b20`（M1 HEAD，含免费 D1 真实 ID）
- 分支：`maolouis/t31-m2-presence-rtc`
- 工作树：`E:\Maltese\Maltese\t31-m2-presence-rtc`
- Worker：`https://maltese-relation.maltese-e0dc025d.workers.dev`
- D1：`maltese-relation` / `2e628c4d-d936-4876-bb53-7cad3d2f0153` / WNAM
- 版本号未变（根 `package.json` 仍为 `2.0.8`）；未 merge/push/tag/Release；未修改 `E:\Maltese2`。

## 1. 本里程碑范围

M2 只做 **1:1 关系内的桌宠状态与 RTC 信令**：

- 服务端 6 条端点：presence PUT/GET、RTC session 创建、signals POST/GET、close。
- 客户端：状态卡、12 网络动作映射、WebRTC DataChannel、8s 回退、仅中转开关、首次 P2P 的 IP 披露确认。
- 不建群聊/聊天/剪贴板/通知/待办/路径字段，不买 TURN，不建桌面常驻窗口。
- `src/App.tsx` 未修改，净增 0；新增/修改单文件均 ≤900 行。

## 2. 服务端端点

| 方法 | 路径 | 要点 |
| --- | --- | --- |
| PUT | `/v1/presence` | Bearer；`{relation_id, seq, character_id, online, action, vitals, sleep_mode, status_text?}`；active 关系；`presence_snapshots` 按 `account_id` 单行 upsert；`seq` 严格单调，旧 seq 返回 `applied:false`；`status_text` NFKC→去 HTML/链接/换行/控制/零宽→折叠空格→≤40 code point，清洗后空 400；`sleep_mode` 只允许 `null/manual/idle`；vitals 四项 0–5。 |
| GET | `/v1/presence/:relation_id?since_seq=` | Bearer；只返回 peer 的 PetPresence；90s 无心跳派生 `online:false`；无快照返回 `{peer:null}`；不返回聊天/设备/路径；每设备 10 次/分钟。 |
| POST | `/v1/rtc/sessions` | Bearer；`{relation_id}`；同一关系已有 active 会话时**复用**，否则条件插入；返回 `session_id`、3 组公共 STUN、`expires_at`、`signal_ttl_seconds=120`、`initiator_account_id`；每关系同时 1 active；每 IP 10 次/分钟。 |
| POST | `/v1/rtc/sessions/:id/signals` | Bearer；`{kind, seq, payload, ttl_seconds?}`；kind 仅 `offer/answer/ice/bye`；`session_id` 只来自路径，body 出现 400；SDP≤8192B、ICE≤2048B、bye≤2048B、总请求≤16384B，超限 413；TTL 固定 120，不协商；POST 间隔 2s。 |
| GET | `/v1/rtc/sessions/:id/signals?since_seq=` | Bearer；只返回 peer（`from_account <> 当前账号`）未过期、未消费信令；按 seq 排序；读取后标记 `consumed_at`；建连期客户端 1s 轮询，连上即停。 |
| POST | `/v1/rtc/sessions/:id/close` | Bearer；空 body；幂等关闭；首次关闭写一条 `bye` 信号；已关闭返回 `idempotent:true`。 |

- `health.stage="M2"`，`implemented` 含 6 条 M2 端点；`features.group_chat=false`、`paid_turn=false`。
- 所有 `/v1/*` 保留 CORS；白名单优先于敏感词根；错误码沿用 M1。
- `presence_snapshots`/`rtc_sessions`/`rtc_signals` 复用 `0001_init.sql`，未新增 migration。

### 2.1 具体口径（handoff 未冻结处的实现选择）

- `PUT` 首次写返回 `applied:true`；旧 seq 不落库，返回当前 `seq/updated_at` 且 `applied:false`，HTTP 200。
- `GET presence` 无 peer 快照返回 200 + `peer:null`，便于客户端显示“等待对方”；不是 404。
- RTC session 创建：同一关系已有 active（未过期且未关闭）时返回同一 `session_id` 和 `reused:true`，双方都可用它拉信令；避免双方各自 create 时互相踢掉。session 有效期 600s；过期后创建新会话。
- close 已关闭返回 200 + `idempotent:true`；首次关闭写 `bye`，`payload_bytes=0`。
- signal GET 的 `since_seq` 使用 `>=`，因为协议 seq 从 0 开始；客户端处理后将本地游标设为 `seq+1`。
- 90s 离线在读取时派生，不写回；`online:false` 的显式心跳立即显示离线。

## 3. 客户端

新增：

- `src/plugins/relation/presence.ts`：`PetState → 12 NetworkAction` 映射、0–100 → 0–5 vitals、`PresenceTracker`（5s 取样，状态变化即时 PUT，服务端 5s 最小间隔；无变化 60s 心跳；60s GET peer；seq 持久化防重启回退）。
- `src/plugins/relation/rtc.ts`：`PeerRtcClient`；3 组公共 STUN；DataChannel `presence/ping/pong/bye`；offer/answer/ice 经 Worker 1s 轮询；8s 未 `datachannel_open` → relay；P2P 10s 心跳，3 次丢失先 `restartIce()` 一次，仍失败 relay；relay 后 5 分钟重试 P2P；支持 `relayOnly`。
- `src/plugins/relation/PeerStatusCard.tsx`：对方小狗状态卡（character/action/vitals/online/status_text），显示“直连/中转/连接中/离线”，含“仅中转”开关。
- `src/plugins/relation/IpDisclosure.tsx`：首次启用 P2P 的公网 IP 披露确认；取消即仅中转。
- `RelationPlugin.tsx` / `api.ts` / `RelationPlugin.css`：接入 M2；token 仍按 M1 localStorage，不写 URL；关系解绑/清除登录时停止同步和 RTC。

12 动作映射：`idle→idle`；`listening/attention→attention`；`working→working`；`pet/chin/happy/love→affectionate`；`eating→eating`；`sleeping→sleeping`；`celebrate→celebrate`；`play/spin/chase/ride/bath/costume→playing`；`pickup→held`；`scared/hide/peek→shy`；`relax→relax`；`angry/cry→upset`；未知→`idle`。

客户端不读聊天正文；`get_active_activity` 只用于把当前前台活动映射为网络动作；`readPetVitals()` 读本地 0–100 指标，不上传设备/路径。

## 4. 测试与构建

工作树内执行（Node 26）：

```powershell
cd E:\Maltese\Maltese\t31-m2-presence-rtc\relation-worker
$env:PATH="E:\node.js;$env:PATH"
& E:\node.js\node.exe scripts\run-tests.mjs   # 121/121
& E:\node.js\node.exe .\node_modules\typescript\bin\tsc -p tsconfig.json

cd ..
& E:\node.js\node.exe .\node_modules\typescript\bin\tsc --noEmit   # 前端 tsc 0
& E:\node.js\node.exe .\node_modules\vite\bin\vite.js build       # Vite build 通过
```

- 服务端全量 **121/121**（M1 107 + M2 14；含 presence upsert/seq、90s offline、清洗/空 400、敏感字段、sleep_mode、vitals、RTC 复用/唯一 active、signal kind/字节/TTL/413/403、close 幂等/bye、限流、无聊天端点）。
- worker tsc **0**；前端 tsc **0**；Vite build 通过（仅 chunk 体积提示）。
- 证据：`E:\temp\t31m2-tests-5.log`、`E:\temp\t31m2-worker-tsc.log`、`E:\temp\t31m2-vite-build.log`。

## 5. 远端 D1 / Worker 联调

- `wrangler 4.171.0`，Node 26；Cloudflare OAuth 本机已登录；未创建新数据库、未购买付费资源。
- `wrangler d1 migrations list maltese-relation --remote` → `✅ No migrations to apply!`（`0001_init` 已应用）。
- `wrangler deploy` 成功；上传 78.81 KiB / gzip 18.05 KiB；Version ID `e269155b-3f17-427a-96d7-5246fc1bdf51`。
- `health` 200，`stage=M2`，`bootstrap_invite_code` 测试后已恢复 `false`，`max_accounts=20`，`paid_turn=false`。
- 远端 smoke **48 项通过**（`E:\temp\t31m2-remote-smoke.log`）：注册 A/B、邀请码、active 关系、presence 双端读写/status_text 清洗、RTC session 复用、3 组 STUN、120s TTL、offer/answer/ice 投递、close 幂等 + bye、refresh 轮换、解绑后 403 `relation_revoked`、无群聊/聊天端点。
- 清理：测试账号及其级联关系/设备/邀请码/presence/session/signal 全部删除；8 张业务表 `COUNT(*)=0`（`E:\temp\t31m2-d1-all-counts-after-cleanup.log`）；临时 `BOOTSTRAP_INVITE_CODE` secret 已删除（`E:\temp\t31m2-secret-delete-final.log`）。
- 本机 `*.workers.dev` 仍被 DNS 解析到 `198.18.1.86`；远端请求使用 Cloudflare DoH 真实边缘 IP `104.21.26.132` + SNI（Node `https` / `--resolve`），浏览器用 `--host-resolver-rules`，不把 fake IP 视为 Worker 不可用。
- esbuild 写输出 `Access is denied` 的本机问题沿用 M1 绕过：同版本 `0.28.2` 的 `esbuild.exe` 副本 + `ESBUILD_BINARY_PATH`；Vite build 再用 `TEMP/TMP=E:\temp\t31m2-temp`。

## 6. 真实 P2P / 8s 回退实测（Edge headless）

环境：Windows Edge `158.0.4370.45`（`--headless=new`），真实远端 Worker，两个测试账号/关系，浏览器页面内两个 `PeerRtcClient` 实例；同一 NAT 下的双端设备模拟，非跨运营商实测。

- P2P：A/B 都进入 `p2p`，`datachannel_open` 约 **6.03s**；A 发 `presence`，B 收到 `action=working`、`status_text=p2p 实测`。
- 8s 回退：用永不 `onopen` 的假 `RTCPeerConnection` 验证客户端定时器，`ice_timeout_8s` 在 **8.28s** 触发 relay。
- 证据：`E:\temp\t31m2-p2p-result.json`、`E:\temp\t31m2-p2p-browser.log`、`E:\temp\t31m2-p2p-run.log`。
- 未做真实跨运营商/对称 NAT 的 TURN 测试（不买 TURN），该类网络会按 8s 回退逻辑走中转。

## 7. 截图

- `docs/screenshots/t31-m2-status-card.png`：关系面板 + 对方状态卡 + 中转标记。

![关系面板状态卡](screenshots/t31-m2-status-card.png)

- `docs/screenshots/t31-m2-ip-disclosure.png`：首次启用 P2P 的 IP 披露确认。

![首次 IP 披露](screenshots/t31-m2-ip-disclosure.png)

- `docs/screenshots/t31-m2-relay-toggle.png`：状态卡与“仅中转（不启用 P2P 直连）”开关特写。

![仅中转开关](screenshots/t31-m2-relay-toggle.png)

## 8. 已知限制 / P2

1. **进程内限流**：presence GET 10/min/device、RTC session 10/min/IP、signal 2s 间隔均为单 isolate 内存计数；跨 isolate 非严格，作为 P2 记录（生产前应迁 D1/DO 原子配额）。
2. **无 TURN**：对称 NAT/严格防火墙会 8s 后回退 relay；P2P 成功后 5 分钟重试；没有跨运营商实测。
3. **session 有效期 600s**：长连接超过 600s 后服务端拒绝新 signal；客户端靠 DataChannel 维持状态，重连需重新 create（当前未实现自动续期，P2）。
4. **DataChannel 心跳重连**：3 次丢失只调用一次 `restartIce()`，未做完整 renegotiation/perfect negotiation；失败即 relay，属可接受的 MVP 行为。
5. **token 存储**：仍按 M1 localStorage（keyring 迁移列为生产前 P2）。
6. **get_active_activity**：仅 Tauri 可用；浏览器预览时动作退化为 idle，不影响服务端联调。
7. **`since_seq` 语义**：当前 GET 用 `>=` 并在读取后消费；多设备同时拉同一 session 时，信令可能只被其中一个设备消费（1:1 单设备场景可接受）。
8. **20 账号上限**：M1 已有 19+2 并发回归测试；M2 未改 auth，远端只读 health `max_accounts=20`，未铺 20 个真实账号做破坏性测试。
9. **依赖联接**：本地 `node_modules` 使用工作树 junction 指向 M1 依赖，不提交；CI/新机需 `npm ci`。

## 9. 交付证据路径（E:\temp）

- `t31m2-worker-deploy.log`
- `t31m2-d1-migrations-list.log`
- `t31m2-remote-smoke.log`
- `t31m2-d1-cleanup.log`
- `t31m2-d1-all-counts-after-cleanup.log`
- `t31m2-secret-delete-final.log`
- `t31m2-tests-5.log`
- `t31m2-vite-build.log`
- `t31m2-p2p-result.json`
- `t31m2-p2p-run.log`
- `t31m2-p2p-browser.log`
- 截图源图：`t31m2-status-card.png` / `t31m2-ip-disclosure.png` / `t31m2-relay-toggle.png`
