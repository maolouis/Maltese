/**
 * Maltese relation-worker —— 2.0.9 冻结契约 v1 的统一出口。
 *
 * 权威参考：E:\Maltese\docs\research-t31-cf-workers-webrtc-delta.md（2026-12-04）
 * 与 docs/research-relationship-plugin.md 的 PetPresence allowlist / 动作映射。
 *
 * 老板 2026-12-03 拍板的 4 项冻结前提：
 *  1. 默认 WebRTC P2P 直连 + 首次开启弹窗披露公网 IP + 设置「仅中转」开关；不买付费 TURN，
 *     只用 3 组公共 STUN，NAT/UDP 失败 8s 内回退 Workers 中转。
 *  2. 内部邀请制最多 20 账号，状态 60s 轮询（5.76 万 req/天、2.88 万 D1 写/天）；
 *     2.0.9 明确不含群聊，不建群聊表 / 接口 / UI。
 *  3. 个人定时提醒走托盘常驻 + 应用内提醒，服务端不建 cron、不发推送。
 *  4. 基线 origin/release e8d3eac 的隔离工作树。
 *
 * 为避免单模块超过 900 行，契约按域拆成 core / presence / signals / datachannel / endpoints，
 * 本文件只做统一 re-export；外部（Worker、测试、spike parity）继续从 contracts.ts 取值。
 */
export * from "./core.ts";
export * from "./presence.ts";
export * from "./signals.ts";
export * from "./datachannel.ts";
export * from "./endpoints.ts";