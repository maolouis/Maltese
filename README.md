<div align="center">
  <img src="assets/pets/linedog-logo.png" alt="Maltese logo" width="96" height="96">

  <h1>Maltese</h1>
  <p><sub>线条小狗桌面助手</sub></p>

  <p>一只住在 Windows 桌面上的线条小狗：陪聊、管待办、记剪贴板、控制音乐、提醒消息，还能帮你刷 B 站和抖音。</p>

  <p>
    <img alt="Version" src="https://img.shields.io/badge/version-2.1.3-orange">
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4">
    <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24C8DB">
    <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB">
    <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
  </p>
</div>

## 这是什么

Maltese 是基于 **Tauri 2 + React 19 + Rust** 的桌面宠物。一条线条小狗常驻桌面，把待办、剪贴板、音乐、消息提醒、快捷入口和 AI 聊天收进一个轻量面板。当前正式版主要面向 Windows 10/11；macOS 仅提供 Apple Silicon 内部演示手动构建，Android 持续迭代中（见下文「正在研发」）。

所有感知与消息预览都在本机完成：不内嵌第三方登录页，不上传聊天、剪贴板或通知内容；消息提醒只保留「有新消息」这个信号。电脑操控（Agent computer use）尚未上线，生产环境保持关闭，见 [docs/t58-computer-use.md](docs/t58-computer-use.md)。

## 快速开始

### 安装

- 从 [Releases](https://github.com/maolouis/Maltese/releases) 下载最新安装包（当前最新正式版为 **v2.1.3**），或运行安装脚本（自动校验 SHA-256、结束旧实例、静默安装）：

```powershell
irm https://raw.githubusercontent.com/maolouis/Maltese/release/scripts/install-latest.ps1 | iex
```

- 安装包未做商业代码签名，首次运行被 SmartScreen 拦住时点「更多信息」→「仍要运行」；手动下载的文件可右键属性勾「解除锁定」并核对随附 SHA-256。
- 若点了「仍要运行」没反应，先退出托盘里的旧实例。
- Windows 版需要 Windows 10/11 x64 和 WebView2 Runtime（Win11 通常自带）。

### 从源码构建

```bash
pnpm install
pnpm tauri dev                   # 完整开发模式
pnpm tauri build --bundles nsis  # 打 NSIS 安装包
```

## 功能一览

**桌宠**

- 三个形象：小白、小鸡毛、小白和小鸡毛；表情可轮播、拖动排序、换成自己的 GIF；拓展表情包插件可追加只读表情素材，停用即回退内置。
- 摸头、陪玩、追球、庆祝等互动；双击弹气泡，右键开聊天，按住左键直接拖。
- 体力 / 情绪 / 亲密 / 专注只影响待机表情轮播，默认开启、可一键关（[docs/pet-vitals-usage.md](docs/pet-vitals-usage.md)）。
- 可指定主屏 / 副屏，DPI 与拔插恢复按目标屏计算（[docs/pet-multi-monitor.md](docs/pet-multi-monitor.md)）；2.1.3 起任务栏伸缩时保持收起/缩边小狗垂直位置，面板、浮层与固定页自动避让任务栏。
- 睡觉缩边、Bongo 键盘模式、云朵气泡串行排队、显示 / 隐藏快捷键、开机自启、OTA 自动更新。
- 小狗日记：顶栏 📖 或系统托盘打开，查看最近 500 条互动与待办记录（[docs/t55-diary.md](docs/t55-diary.md)）。
- V13 3D 桌宠预览（2.1.3 起，默认关闭）：独立设置窗口的 GIF 轮播设置上方可开启 WebGL2 预览，支持小白 / 小鸡毛、9 个姿势与 8 种表情；桌面仍使用原生 2D 窗口（[docs/pet-characters.md](docs/pet-characters.md#v13-webgl2)）。

**快捷面板与插件**

- 打开即聚焦的应用搜索（↑↓ 选择、Enter 打开），快捷方式支持拖动排序；📌 固定到桌面支持内置页与插件页，插件停用后对应固定页回到快捷页。
- **6 个官方预置插件**随安装包/便携包直接提供（自动刷视频、关系、Orca 监控、抖音运营、拓展表情包、[抖音小站小游戏合集](docs/douyin-minigames.md)）：预置身份无需手装、不可卸载、可启停与固定，篡改时按随包基线校验拦截；第三方本地插件通过插件中心按 zip 或文件夹安装（先预览并确认能力，执行 manifest v2 严格契约），可升级 / 停用 / 卸载并选择是否删除数据（[docs/plugins.md](docs/plugins.md)）。
- 旧版 `data/plugins` 下的官方插件目录在首次启动时自动备份迁移；`billiards`（台球原生窗口仍可用）、`hello-world` 不随包预置，旧 id `relationship` 已退役。

**待办 / 剪贴板 / 音乐**

- 今日待办、每日笔记、历史归档与复盘，Markdown 保存，未完成自动顺延。
- 剪贴板文本与图片历史，支持搜索、收藏、备注。
- 读取系统媒体会话，显示歌名、封面与歌词，可播放、暂停、切歌、调音量。

**聊天**

- 三种后端：本机 DSH CLI、OpenAI 兼容的本地模型、豆包 CLI；**新装默认豆包 CLI**，缺 CLI 时只做安装/登录引导，老用户保留原后端。支持多轮、图片、公式渲染与表情包。
- 主动聊天可分别开关「记录到聊天框」「记录到小狗日记」；默认只写聊天框，气泡始终照常显示。
- Agent 工具权限分四档（严格 / 只读 / 读写 / 全部），按 CLI 分别保存；仅豆包支持非严格档，DSH 和本地 CLI 固定严格。默认严格；「全部」档每次启动后须阅读风险警告并在 5 秒倒计时后点击「确认启用」（2.1.3 起无需输入短语），聊天页可一键降级，审计不可写时回落严格。命令执行不等价于 OS 沙箱，请核对风险并在用完后降级（[docs/agent-permissions.md](docs/agent-permissions.md)）。
- 收尾只回收自己拉起的 `acp serve` 进程，不影响豆包 CLI 共享后台服务；旧会话失效会自动新建会话重试（[docs/t48-doubao-cli-process-and-session.md](docs/t48-doubao-cli-process-and-session.md)）。生成过程可随时停止，取消不留半句记录（[docs/pet-chat.md](docs/pet-chat.md)）。
- 抖音 AI 指令支持只读查询与回复提案：AI 不能自行确认或发送，回复须由主人在「抖音运营」确认卡核对后发送（[docs/t61-douyin-ops-mvp.md](docs/t61-douyin-ops-mvp.md)）。

**消息提醒**

- 微信看任务栏闪烁、QQ 看通知条数，只提示「有新消息」，不读取发送人或正文；隐私边界见 [docs/research-wechat-qq-message-source.md](docs/research-wechat-qq-message-source.md)。

**刷视频**

- 用独立浏览器 profile 登录 B 站 / 抖音 / 小红书（均需登录），后台自动翻页，不碰日常浏览器登录态。
- 评论默认只预演；开启实发后可勾选「每条评论先弹气泡确认」（不点「发布」绝不发送，取消/过期/切走均不发送，受 10 分钟间隔与免打扰约束）。看视频时可按内容联动桌宠情绪动作，见 [docs/video-plugin-usage.md](docs/video-plugin-usage.md) 与 [docs/video-comment-confirm.md](docs/video-comment-confirm.md)。登录、验证码与风控提示由人工处理，遇风险限制直接停止。

**关系（闭门内测）**

- 2.1.0 起绑定改为双方确认的双向配对，支持关系页双犬踢球（限时邀请、六回合攻防、服务端结算）。桌面关系构建不内置公网端点，需管理员填写 `https://` 端点，见 [docs/t56-relation-pairing.md](docs/t56-relation-pairing.md) · [docs/t57-soccer-client.md](docs/t57-soccer-client.md)。

**Orca 监控**

- 直接读本机 `orca` CLI 只读 JSON（待审批 `needs_you`、运行中会话、模型额度），点击回到工作区/终端级；待审批、待回复与任务完成/失败可弹桌宠气泡提醒，同一消息不重复弹（[docs/research-t15-orca-cli-plugin.md](docs/research-t15-orca-cli-plugin.md) · [docs/t15-orca-bubble.md](docs/t15-orca-bubble.md)）。

## 文档入口

| 想看什么 | 去哪里 |
| --- | --- |
| 设置项、模型、隐私、插件与常见错误 | [docs/user-manual.md](docs/user-manual.md) |
| 最新发布说明与安装校验 | [v2.1.3](docs/releases/v2.1.3.md) · [v2.1.2](docs/releases/v2.1.2.md) · [v2.1.1](docs/releases/v2.1.1.md) |
| macOS Apple Silicon 内部演示构建 | [docs/macos-build.md](docs/macos-build.md) |
| 抖音小站小游戏合集插件 | [docs/douyin-minigames.md](docs/douyin-minigames.md) |
| 聊天、记忆、自我状态 | [docs/pet-chat.md](docs/pet-chat.md) · [docs/pet-vitals-usage.md](docs/pet-vitals-usage.md) |
| Agent 权限与审计 | [docs/agent-permissions.md](docs/agent-permissions.md) |
| 刷视频、评论与每日小结 | [docs/video-plugin-usage.md](docs/video-plugin-usage.md) · [docs/video-automation.md](docs/video-automation.md) |
| 多屏与窗口位置 | [docs/pet-multi-monitor.md](docs/pet-multi-monitor.md) |
| 插件开发与预置契约 | [docs/plugins.md](docs/plugins.md) |
| 数据目录与迁移 | [docs/data-directory-plan.md](docs/data-directory-plan.md) |
| 启动卡死、快捷键失效 | [docs/diagnostics/startup-hang-playbook.md](docs/diagnostics/startup-hang-playbook.md) · [docs/keyboard-shortcuts.md](docs/keyboard-shortcuts.md) |
| 待办进度与已知问题 | [docs/TODO.md](docs/TODO.md) |

## 正在研发

- **多端后续（T-69 / T-70 / T-73，计划 v2.1.4 继续推进）**：macOS 目前仅有 Apple Silicon 内部演示构建（未经真机验证，正式签名公证与常驻体验未完成）；Android 小组件、待办同步与聊天代码已合入，但 v2.1.2 / v2.1.3 发布时均未重编上架 APK，真机联调与 HTTPS 安全同步待完成。
- **桌面 3D 与 3D 世界（T-63 / T-64）**：T-63 小狗 3D 世界插件（上帝 / 小狗视角）尚未上线；T-64 桌面 3D 常驻在 v2.1.3 已先落地设置页内 V13 预览，桌面扩展计划后续版本推进。
- **动作表情对应复核（T-68）**：追球等动作 GIF 对应复核原定 2.1.1 修复，截至 v2.1.3 未上线，归属版本待确认。
- **待排期增强（T-65 / T-66 等）**：聊天界面「小狗的灵魂」hover 浮层（T-65）、支持创建通用定时任务（T-66）等待做项，版本待确认。完整清单见 [docs/TODO.md](docs/TODO.md)。

## 桌宠形象预览

| 待机 | 开心 | 睡觉 |
| --- | --- | --- |
| ![待机](assets/pets/chars/xiaobai/idle/emm.gif) | ![开心](assets/pets/chars/xiaobai/happy/p12-1.gif) | ![睡觉](assets/pets/rest.gif) |

素材在 `assets/pets/chars/xiaobai|xiaojimao|shared/<动作>/`；新增或替换后跑 `node scripts/build-pet-manifest.mjs` 重新生成清单。

## 技术栈与结构

- 前端：React 19 + TypeScript + Vite 7；桌面壳：Tauri 2（Rust）；原生能力走 Win32 API。
- `src/` React 前端，`src-tauri/src/` Rust 后端，`assets/pets/` GIF 素材，`docs/` 功能与发布文档，`scripts/` 构建与发布脚本。
- 架构细节见 [docs/architecture.md](docs/architecture.md)，打包与分发见 [docs/distribution.md](docs/distribution.md)。

## 参考与致谢

参考了 [fly-island](https://github.com/flyl1u/fly-island)（基础工程）、[LineDogPet](https://github.com/Mrjiumeng/LineDogPet)（线条小狗素材与互动）、[dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（桌宠状态分层）、[dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) 与 [dsh-douyin-agent](https://github.com/LockyBee/dsh-douyin-agent)（视频翻页思路），以及 [Fusion Pixel Font](https://github.com/TakWolf/fusion-pixel-font)（像素字体）。各项目代码、素材与字体版权归原作者所有，使用时请遵守对应许可证。

## License

代码采用 [MIT License](LICENSE)；线条小狗美术素材不适用 MIT License，禁止商用。

> 数据默认存放在安装目录 `data/`；安装目录只读时回退到 `%LOCALAPPDATA%\com.maolouis.maltese\data`，可用 `MALTESE_DATA_DIR` 覆盖。