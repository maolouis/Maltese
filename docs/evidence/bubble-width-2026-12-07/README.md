# 小狗右键/悬停气泡加宽对照（2026-12-07）

用 Chrome headless 渲染 `src/PetBubble.css`，固定舞台宽度模拟真实 bubble 窗（旧 300 / 新 400），
并在 `.pet-bubble-panel__links` 中放入动态插件名做布局回归。截图不是生产窗口抓图，
但按钮宽度、内边距、是否溢出均由浏览器实际测量。

![加宽前：300px 窗口，关系（邀请制）与 Orca 监控互相挤占](before-300px.png)

![加宽后：400px 窗口，3 列 × 104px，插件名整字显示](after-400px.png)

## 实测

| 指标 | 加宽前 | 加宽后 |
| --- | --- | --- |
| bubble 窗逻辑宽 | 300px | 400px |
| `.pet-bubble-panel` 实际宽 | 252px | 352px |
| 快捷入口列数 | 4 列 | 3 列 |
| 单格按钮宽 / 文本宽 | 51.8px / 40px | 104px / 92px |
| 「关系（邀请制）」75px | 溢出 | 完整 |
| 「Orca 监控」45px | 溢出 | 完整 |
| 「小狗刷视频」52px | 溢出 | 完整 |

窄屏由 Rust `clamp_bubble_width_to_safe` 先把窗口宽度夹进显示器 safe rect，
CSS `repeat(auto-fit, minmax(96px, 1fr))` 再按实际容器宽度退到 2 列/1 列。
