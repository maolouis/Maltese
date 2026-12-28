<div align="center">
  <img src="assets/pets/linedog-logo.png" alt="Maltese logo" width="96" height="96">

  <h1>Maltese</h1>
  <p><sub>线条小狗桌面助手</sub></p>

  <p>一只住在 Windows 桌面上的线条小狗：陪聊、管待办、记剪贴板、控制音乐、提醒消息，还能帮你刷 B 站和抖音。</p>

  <p>固定到桌面的台球页提供打开全屏窗口的原生入口；停用（或第三方卸载）的插件页会回到快捷页。</p>

  <p>
    <img alt="Version" src="https://img.shields.io/badge/version-2.1.3-orange">
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4">
    <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24C8DB">
    <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB">
    <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
  </p>
</div>

关系页提供双犬踢球：配对双方需打开关系页才能发现限时邀请，可接受或拒绝邀请并在球场中进行六回合进攻与守门。比分、超时与断线恢复由服务端结算；离开关系页会停止对局同步。接口与部署说明见 [relation-worker/README.md](relation-worker/README.md)，客户端设计见 [docs/t57-soccer-client.md](docs/t57-soccer-client.md)。

## 这是什么

Maltese 是基于 **Tauri 2 + React 19 + Rust** 的 Windows 桌面宠物。一条线条小狗常驻桌面，把待办、剪贴板、音乐、消息提醒、快捷入口和 AI 聊天收进一个轻量面板。

电脑操控功能尚未上线：系统级网络防旁路尚未实证，联网自动操控保持关闭。开发状态和剩余安全门槛见 [docs/t58-computer-use.md](docs/t58-computer-use.md)。

所有感知与消息预览都在本机完成：不内嵌第三方登录页，不上传聊天、剪贴板或通知内容；消息提醒只保留「有新消息」这个信号。

## 快速开始

### 安装

- 从 [Releases](https://github.com/maolouis/Maltese/releases) 下载最新安装包，或直接跑安装脚本（自动校验 SHA-256、结束旧实例、静默安装）：

```powershell
irm https://raw.githubusercontent.com/maolouis/Maltese/release/scripts/install-latest.ps1 | iex
```

- 首次运行被 SmartScreen 拦住：点「更多信息」→「仍要运行」；手动下载的文件可在右键属性里勾「解除锁定」。
- 点了「仍要运行」没反应，多半是托手里还有旧版在跑：先退出旧实例，或直接用上面的脚本。
- 需要 Windows 10/11 x64 和 WebView2 Runtime（Win11 通常自带）。发布包只有一个 `maltese-assistant.exe`。

### 从源码构建

```bash
pnpm install
pnpm tauri dev                   # 完整开发模式
pnpm tauri build --bundles nsis  # 打 NSIS 安装包
```

## 功能一览

**桌宠**

- 三个形象：小白、小鸡毛、小白和小鸡毛；表情可轮播、拖动排序、换成自己的 GIF。
- 摸头、陪玩、追球、庆祝等互动；双击弹气泡，右键开聊天，按住左键直接拖。
- 体力 / 情绪 / 亲密 / 专注只影响待机时轮播哪张表情，默认开启、可一键关。细节见 [docs/pet-vitals-usage.md](docs/pet-vitals-usage.md)。
- 可指定主屏 / 副屏，DPI 与拔插恢复都按那块屏算，见 [docs/pet-multi-monitor.md](docs/pet-multi-monitor.md)。
- 睡觉缩边、Bongo 键盘模式、云朵气泡（串行排队，聊天与通知不丢条）、显示 / 隐藏快捷键、开机自启、OTA 自动更新。

**快捷面板**

- 打开即聚焦的应用搜索，↑↓ 选择、Enter 打开；快捷方式支持拖动排序。
- 官方 6 个宿主插件（自动刷视频、关系、Orca 监控、抖音运营、拓展表情包、[抖音小站小游戏合集](docs/douyin-minigames.md)）随安装包/便携包以 **Preset 预置**直接提供，无需手装，支持启停与固定到桌面、不可卸载，篡改时按随包 `preset-baseline.json` 校验拦截；第三方本地插件通过插件中心按 zip 或文件夹安装（先预览并确认能力），可升级 / 停用 / 卸载并选择是否删除插件数据；2.1.1（含 T-71 hotfix）起使用 manifest v2 严格契约、包校验、后端停用与完整性强制校验、动作运行加固与最小审计，旧 v1 插件保持兼容；桌面图标台球原生窗口仍可用，旧本地官方插件目录会自动无损备份迁移，详见 [docs/plugins.md](docs/plugins.md) 的「2.1.1 插件安全契约（T-49，S1–S7）」一节。

**待办 / 剪贴板 / 音乐**

- 今日待办、每日笔记、历史归档与复盘，Markdown 保存，未完成自动顺延。
- 剪贴板文本与图片历史，支持搜索、收藏、备注。
- 读取系统媒体会话，显示歌名、封面与歌词，可播放、暂停、切歌、调音量。

**聊天**

- 三种后端：本机 DSH CLI、OpenAI 兼容的本地模型、豆包 CLI；**新装默认豆包 CLI**，缺 CLI 时只做安装/登录引导（不自动执行 npm），老用户保留原后端。支持多轮、图片、公式渲染与表情包。
- 主动聊天可分别开关「记录到聊天框」「记录到小狗日记」；默认只写聊天框，气泡始终照常显示。
- 生成过程可随时停止，取消不会留下半句记录。配置与排错见 [docs/pet-chat.md](docs/pet-chat.md)。
- 桌宠聊天可用抖音只读/提案技能看作品与评论、起草回复提案；AI 不能确认或发送，回复必须由主人在「抖音运营」确认卡核对勾选后由后端唯一写路径发送并尝试回读。详见 [docs/t61-douyin-ops-mvp.md](docs/t61-douyin-ops-mvp.md)。

- Agent 工具权限分四档（严格 / 只读 / 读写 / 全部），按 CLI 分别保存；仅豆包支持全部档，DSH 和本地 CLI 固定严格。全部档须显式确认，重启后重新确认，聊天页可一键降级；审计不可写时有效状态收敛到严格。工具写路径与路径参数拦截自保护目录，但命令执行不等价于 OS 沙箱，命令可能间接访问受保护目录，请自行核对命令风险并在用完后降级。详见 [docs/agent-permissions.md](docs/agent-permissions.md)。
- 收尾只回收自己拉起的那个 `acp serve`（单进程 `taskkill /F /PID`，**不带 `/T`**），绝不会连带打死豆包 CLI 全机共享的 `doubao.exe --type=service`；旧会话句柄失效（工作目录变了/被清理）会自动新建会话重试。详见 [docs/t48-doubao-cli-process-and-session.md](docs/t48-doubao-cli-process-and-session.md)。

**消息提醒**

- 开启 Agent「全部」权限时，阅读风险警告并在 5 秒后点击「确认启用」即可，无需输字。重启后需重新确认。[权限与审计](docs/agent-permissions.md)
- Windows 任务栏伸缩时，收起和缩边的小狗保持原来的垂直位置。即使指定了显示器，也能把小狗拖到任务栏收起后露出的屏幕边缘。应用启动后，展开面板、浮层、气泡和固定页被任务栏遮挡时会自动避让。
- 微信看任务栏闪烁、QQ 看通知条数，只提示「有新消息」，不读取发送人或正文。
- 隐私边界与验证结论见 [docs/research-wechat-qq-message-source.md](docs/research-wechat-qq-message-source.md)。

**刷视频**

- 用独立浏览器 profile 登录 B 站 / 抖音 / 小红书（均需登录），后台自动翻页；不碰你日常浏览器的登录态。
- 评论默认只预演，开启后才提交并回读；可勾选「每条评论先弹气泡确认」，不点「发布」绝不发送，取消/过期/切走/停止均不提交（10 分钟间隔、每日 10 条、60s 超时，复用主动聊天免打扰）。视频看够 8s 后按标题/标签给桌宠换对应情绪动作 4–8s，无可用帧或低置信回落默认待机。见 [docs/video-plugin-usage.md](docs/video-plugin-usage.md)、[docs/video-comment-confirm.md](docs/video-comment-confirm.md)。登录、验证码与风控由人工处理，遇到安全限制或网络风险等风控提示直接停止。自检显示各通道实际能力。

**Orca 监控**

- Agent 页直接读本机 `orca` CLI 的只读 JSON：待审批（仅 `needs_you` 的 `items[]`）、运行中会话与
  模型额度；点击只回到工作区/终端级，审批条目仅在本页高亮。边界与实测口径见
  [docs/research-t15-orca-cli-plugin.md](docs/research-t15-orca-cli-plugin.md)。
- T-15 追加的桌宠气泡会提醒待审批、待回复提问和任务完成/失败；点气泡打开对应会话或监控页，
  同一稳定 id 不重复弹，重启不补播。见 [docs/t15-orca-bubble.md](docs/t15-orca-bubble.md)。

## 文档入口

| 想看什么 | 去哪里 |
| --- | --- |
| 设置项、模型、隐私、插件与常见错误 | [docs/user-manual.md](docs/user-manual.md) |
| 安装、升级、校验 SHA-256 | [docs/releases/v2.1.3.md](docs/releases/v2.1.3.md) |
| macOS Apple Silicon 内部演示版手动 CI 构建、Gatekeeper 解除与模块边界 | [docs/macos-build.md](docs/macos-build.md) |
| 聊天、记忆、自我状态 | [docs/pet-chat.md](docs/pet-chat.md) · [docs/pet-vitals-usage.md](docs/pet-vitals-usage.md) |
| 刷视频、评论与每日小结 | [docs/video-plugin-usage.md](docs/video-plugin-usage.md) · [docs/video-automation.md](docs/video-automation.md) |
| 多屏与窗口位置 | [docs/pet-multi-monitor.md](docs/pet-multi-monitor.md) |
| 插件开发 | [docs/plugins.md](docs/plugins.md) |
| 数据目录与迁移 | [docs/data-directory-plan.md](docs/data-directory-plan.md) |
| 原生桌宠 / 面板紧贴的底座契约（T-60、T-59 切片 A） | [docs/t60-slice-a-contracts.md](docs/t60-slice-a-contracts.md) |
| 原生桌宠窗口实验与当前边界（默认关闭；交接、关闭确认与退出收尾） | [docs/t60-slice-b-native-pet.md](docs/t60-slice-b-native-pet.md) |
| 启动卡死、快捷键失效 | [docs/diagnostics/startup-hang-playbook.md](docs/diagnostics/startup-hang-playbook.md) · [docs/keyboard-shortcuts.md](docs/keyboard-shortcuts.md) |
| 待办进度与已知问题 | [docs/TODO.md](docs/TODO.md) |

## 正在研发

完整清单、状态与影响统一维护在 [docs/TODO.md](docs/TODO.md)，首页不再逐条罗列。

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

The proactive chat self-test closes the island before running. The same action is available in the embedded and separate settings windows and still respects the hourly limit and proactive level.
# 小狗日记

展开小狗后可使用顶栏的 📖 按钮，或从系统托盘菜单直接打开小狗日记，查看最近 500 条互动和待办记录。主动聊天是否写入日记可在设置中控制。
关系账号恢复码仅在当前界面临时展示，不保存在浏览器存储中；请在关闭前妥善保存。

窗口隐藏或失焦后，迟到的账号响应不会重新展示恢复码。

电脑操控在生产环境固定关闭；全部权限需在设置窗口确认风险。

<!-- T-59 C-3a -->
原生桌宠模式提供独立的草稿面板；旧渲染模式仍为默认设置。
草稿保存失败时可继续编辑并重试；恢复到旧渲染窗口后会重新测量布局。

### 原生状态迁移

启用原生渲染时，仅迁移必要的位置与语言偏好。启动时会清理状态文件中旧版遗留的完整本地存储快照。

原生草稿面板使用 `?window=panel` 入口，并兼容原有 `?view=panel` 入口。

草稿恢复时，未完成持久化的内容保持可编辑和可重试，直到保存成功；关系账号旧会话会移除历史恢复码字段。

Read-root expansion requires a successful audit record; narrowing remains available if auditing fails.

### V13 3D 桌宠预览

在独立设置窗口的 GIF 轮播设置上方点击「开启 V13 3D 桌宠预览」。可切换小白、小鸡毛、9 个姿势和 8 种表情，拖动旋转、滚轮缩放。预览默认关闭，仅在设置页内显示，桌面继续使用原生 2D 分层窗口。详见 [V13 资产与渲染说明](docs/pet-characters.md#v13-webgl2)。
