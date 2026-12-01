# Phase 2A Gate-0 独立验收（状态记录）

> 2026-12-01 · 只记录验收口径与当前状态，不含实现细节。
> 冷启动与 WebView2 崩溃恢复的旧验收见 [test-report-startup-webview.md](test-report-startup-webview.md)
> （2026-11-29，B1/B2 40/40 PASS，与本文范围不同，不能互相代表）。

## 口径

| 门 | 要求 |
| --- | --- |
| G1 | 隔离启动根，以及数据 / profile / report / log / bootstrap 的隔离 |
| G2 | 动态首窗 ACK 后销毁重建 20 轮：进程归零、无 `ERROR_BUSY`、内存回落 |
| G3 | 浏览器 PID / 创建时间 / 代次身份链、退出事件匹配、frame/action hash 证据 |
| G4 | COM/STA 事件归属、显式解绑、多轮确定性收尾 |

## 当前状态（2026-12-01）

- G1：通过。
- G2–G4：未通过；真实销毁重建 **0/20**。
- 结论：Gate-0 尚未通过，需在可见桌面与可重复的 WebView2 观测条件下重开验收。
- 本文只反映上述日期的验收状态；后续结果另起日期追加，不改写历史口径。
