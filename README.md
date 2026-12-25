<div align="center">
  <img src="assets/pets/linedog-logo.png" alt="Maltese logo" width="96" height="96">

  <h1>Maltese</h1>
  <p><sub>线条小狗桌面助手</sub></p>

  <p>一只住在 Windows 桌面上的线条小狗：陪聊、管待办、记剪贴板、控制音乐、提醒消息，还能帮你刷 B 站和抖音。</p>

  <p>
    <img alt="Version" src="https://img.shields.io/badge/version-2.1.0-orange">
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4">
    <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24C8DB">
    <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB">
    <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
  </p>
</div>

## 这是什么

Maltese 是基于 **Tauri 2 + React 19 + Rust** 的 Windows 桌面宠物。一条线条小狗常驻桌面，把待办、剪贴板、音乐、消息提醒、快捷入口和 AI 聊天收进一个轻量面板。

所有感知与消息预览都在本机完成：不内嵌第三方登录页，不上传聊天、剪贴板或通知内容；消息提醒只保留「有新消息」这个信号。

电脑操控（Agent computer use）尚未上线：系统级网络防旁路尚未实证，生产环境保持关闭，见 [docs/t58-computer-use.md](docs/t58-computer-use.md)。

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
- 小狗日记：展开小狗后点顶栏 📖，或从系统托盘打开，查看最近 500 条互动与待办记录；主动聊天是否写入日记可在设置里单独开关。见 [docs/t55-diary.md](docs/t55-diary.md)。

**快捷面板**

- 打开即聚焦的应用搜索，↑↓ 选择、Enter 打开；快捷方式支持拖动排序。
- 插件中心按 zip 安装，可停用 / 卸载；桌面图标台球等玩法都在插件里，见 [docs/plugins.md](docs/plugins.md)。随包分发 5 个插件 zip（自动刷视频 / 关系 / 关系·邀请制 / Orca 监控 / 抖音运营），默认不预装、需自行安装；台球与 hello-world 只在源码示例，不随包。
- 📌 固定到桌面支持内置页与插件页；固定窗的「快捷」页单独排版，插件停用或卸载后对应固定页回到快捷页。

**待办 / 剪贴板 / 音乐**

- 今日待办、每日笔记、历史归档与复盘，Markdown 保存，未完成自动顺延。
- 剪贴板文本与图片历史，支持搜索、收藏、备注。
- 读取系统媒体会话，显示歌名、封面与歌词，可播放、暂停、切歌、调音量。

**聊天**

- 三种后端：本机 DSH CLI、OpenAI 兼容的本地模型、豆包 CLI；**新装默认豆包 CLI**，缺 CLI 时只做安装/登录引导（不自动执行 npm），老用户保留原后端。支持多轮、图片、公式渲染与表情包。
- 主动聊天可分别开关「记录到聊天框」「记录到小狗日记」；默认只写聊天框，气泡始终照常显示。
- Agent 工具权限分四档（严格 / 只读 / 读写 / 全部），按 CLI 分别保存；仅豆包支持非严格档，DSH 和本地 CLI 固定严格。默认严格；「全部」档须每次启动后显式确认，聊天页可一键降级；审计不可写时自动回落严格。工具写路径拦截自保护目录，但命令执行不等价于 OS 沙箱，请自行核对命令风险并在用完后降级。详见 [docs/agent-permissions.md](docs/agent-permissions.md)。
- 收尾只回收自己拉起的 `acp serve` 进程，不影响豆包 CLI 共享的后台服务；旧会话失效会自动新建会话重试。详见 [docs/t48-doubao-cli-process-and-session.md](docs/t48-doubao-cli-process-and-session.md)。
- 生成过程可随时停止，取消不会留下半句记录。配置与排错见 [docs/pet-chat.md](docs/pet-chat.md)。

**消息提醒**

- 微信看任务栏闪烁、QQ 看通知条数，只提示「有新消息」，不读取发送人或正文。
- 隐私边界与验证结论见 [docs/research-wechat-qq-message-source.md](docs/research-wechat-qq-message-source.md)。

**刷视频**

- 用独立浏览器 profile 登录 B 站 / 抖音 / 小红书（均需登录），后台自动翻页；不碰你日常浏览器的登录态。
- 评论默认只预演，开启后才提交并回读；登录、验证码与风控由人工处理，遇到安全限制或网络风险等提示直接停止。自检显示各通道实际能力。见 [docs/video-plugin-usage.md](docs/video-plugin-usage.md)。

**关系（闭门内测）**

- ≤20 人闭门内测。2.1.0 起绑定改为双方确认的双向配对；关系页可发起双犬踢球（30 秒限时邀请，同意后六回合攻防，比分、超时与断线由服务端结算，离开关系页即停止同步）。生产构建不内置公网端点，需管理员在高级设置填写 `https://` 端点。见 [docs/t56-relation-pairing.md](docs/t56-relation-pairing.md) · [docs/t57-soccer-client.md](docs/t57-soccer-client.md)。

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
| 安装、升级、校验 SHA-256 | [docs/releases/v2.1.0.md](docs/releases/v2.1.0.md) |
| 聊天、记忆、自我状态 | [docs/pet-chat.md](docs/pet-chat.md) · [docs/pet-vitals-usage.md](docs/pet-vitals-usage.md) |
| Agent 权限与审计 | [docs/agent-permissions.md](docs/agent-permissions.md) |
| 刷视频、评论与每日小结 | [docs/video-plugin-usage.md](docs/video-plugin-usage.md) · [docs/video-automation.md](docs/video-automation.md) |
| 多屏与窗口位置 | [docs/pet-multi-monitor.md](docs/pet-multi-monitor.md) |
| 插件开发 | [docs/plugins.md](docs/plugins.md) |
| 数据目录与迁移 | [docs/data-directory-plan.md](docs/data-directory-plan.md) |
| 启动卡死、快捷键失效 | [docs/diagnostics/startup-hang-playbook.md](docs/diagnostics/startup-hang-playbook.md) · [docs/keyboard-shortcuts.md](docs/keyboard-shortcuts.md) |
| 待办进度与已知问题 | [docs/TODO.md](docs/TODO.md) |

## 正在研发

- **优先处理（先办）**：小狗插件更新与合法化——修复插件安全标准（T-49）上线后官方与已有插件被判「未安装登记」或 `ui: host` 受限而无法打开的问题，让刷视频、抖音运营、关系、Orca 监控、拓展表情包等插件更新到当前版本、取得合法信任身份与安装登记并正常可用（T-71，老板拍板方式 1：v2.1.1 hotfix，分支 `maolouis/t71-hotfix`、基线 `bf3deef`、版本号保持 `2.1.1`；2026-12-25 已完成 Windows 测试环境弹窗修复、预置基线 LF/CRLF 对齐及 Review 5 项 P1 信任边界返工，冻结提交 `379756d0f780bc87d521f8b11bdbebbf18bb5102`（短 SHA `379756d`）：独立 QA PASS、Gemini 4 Neon high 框架审查 PASS、本地双场景验证包 BUILD_OK（`F:\temp\maltese-t71-hotfix-verify-379756d`，含 `upgrade-drill` / `portable` / `installer`），Cargo 构建缓存已清理；未 push、未打 tag、未发版、未改动正式实例 `E:\Maltese2`，跟单 #219 已置 `needs-you`，正式发版与上线须老板明确批准；老板 2026-12-25 拍板先自行双击演练验证包验收，暂不 push/Release/覆盖 `E:\Maltese2`，待验收结论再定）。
- **2.1.1 已发布，剩余在研项继续推进**：v2.1.1 已于 2026-12-23 正式发布（含 Android MVP T-45、插件安全标准 T-49、抖音 AI 指令 T-61、表情情绪匹配 T-62、拓展表情包 T-67）；小狗 3D 世界插件（T-63）与全部动作表情对应复核（T-68）尚未合入 v2.1.1，归属版本待确认。详见 [docs/TODO.md](docs/TODO.md)。
- **2.1.2（已排期）**：macOS（Mac）客户端版本——可在 Mac 上安装并常驻桌面的客户端（T-69）；手机端（Android）完善——App 内新增「添加桌面小组件」按键、图标复用 Maltese、完善可同步功能并接入主人提供的腾讯云服务器同步（T-70）。详见 [docs/TODO.md](docs/TODO.md)。
- **待排期（版本待确认）**：3D 小狗形象在桌面常驻（T-64）；小狗的灵魂 hover——在聊天界面把小狗的灵魂做成悬停即可看到的浮层（T-65）；支持创建定时任务（T-66）。详见 [docs/TODO.md](docs/TODO.md)。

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
