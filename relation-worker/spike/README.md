# T-31 M0 WebRTC spike

零依赖、可复现的浏览器实测：双 `RTCPeerConnection` + `RTCDataChannel` loopback、三组公共 STUN 的
`srflx` 收集成功率/耗时、以及 STUN 全失败 / WebRTC 禁用时 8 秒内回退 `relay` 的状态机行为。

## 运行

```powershell
node spike/run-spike.mjs --browser edge
node spike/run-spike.mjs --browser chrome
node spike/run-spike.mjs --browser both --timeout 120000
```

- 页面由本地 `http://127.0.0.1:<随机端口>` 提供，不依赖外网静态资源。
- 无头浏览器：`--headless=new`，失败自动重试 `--headless`；两者都拿不到结果就写
  `spike/results/<browser>-failure.json`（含 stderr 尾部），**不会伪造结果**。
- 结果默认写到 `spike/results/<browser>-<时间戳>.json`，也可以用 `--out` 指定。

## 验证内容

| check id | 说明 |
| --- | --- |
| `loopback.datachannel` | 同一浏览器内两个 PeerConnection 通过 DataChannel 互发 PetPresence 消息 + `pong` 回程；不需要摄像头/麦克风权限，trickle ICE 由两端互转 candidate |
| `stun.stun:stun.cloudflare.com:3478` | 三组公共 STUN 分别测 `srflx` 数量、首个 srflx 耗时、gather 总耗时（5s 软超时） |
| `stun.stun:stun.l.google.com:19302` | 同上 |
| `stun.stun:global.stun.twilio.com:3478` | 同上 |
| `fallback.stun_all_fail` | 三组 TEST-NET 不可达 STUN 模拟 NAT/UDP 全失败，用与 `src/policy.ts` 同语义的状态机（`idle → open_panel → signaling → 8s ice_timeout → relay`）验证 8 秒回退 |
| `fallback.webrtc_disabled` | 临时置空 `RTCPeerConnection`/`RTCDataChannel`，能力探测立即回退 `relay`（0ms） |

## 隐私

结果文件只记录 candidate **类型计数** 与耗时，不记录任何 IP、地址、SDP 内容。
`spike/policy.js` 是 `src/policy.ts` 的浏览器镜像，`tests/spike-policy-parity.test.ts` 强制两边一致。

## 环境限制处理

如果本机无头浏览器被策略拦截（例如企业策略禁止 headless），runner 会保留 stderr 日志与失败诊断；
此时可人工在普通窗口打开本目录的 `index.html`（通过任意静态服务器），页面会显示同一份 JSON。
