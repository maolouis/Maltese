# AGENTS.md

本文件面向在该仓库中工作的 AI 编程助手，说明项目背景、常用命令与代码边界。在动手前请先阅读本文件。

## 项目概览

Maltese 是一个 Windows 桌面宠物助手（Tauri 2 + React 19），以线条小狗桌宠形态
常驻桌面，集成了待办、剪贴板、音乐控制（读取本机媒体会话）、QQ/微信/邮箱通知、有道翻译、
Clash/Watt、PowerToys 和常用脚本等功能。

项目从 E:\fly-island 复制改造，素材来自 E:\LineDogPet\LineDogPetv2.8.3。

## 技术栈

- 前端：React 19、TypeScript、Vite 7
- 桌面壳：Tauri 2（Rust）
- 图标：lucide-react
- 包管理：pnpm
- 实机构建：Windows（Linux 沙箱可做前端和 mini crate 的 cargo check，但不能链接和打包）

## 目录结构

```
.
├── src/                      # React 前端
│   ├── App.tsx               # 核心 UI（汪汪状态、交互、快捷面板、设置）
│   ├── App.css               # 主要样式
│   ├── IslandShell.tsx → App.tsx  # 悬浮壳组件
│   ├── OnboardingPanel.tsx   # 首次运行向导
│   ├── petAssets.ts          # GIF 素材清单与随机选取
│   ├── petCharacters.ts      # 小白/小鸡毛/双狗形象、动作映射与回退链
│   ├── petCharacterAssets.generated.ts # 由 scripts/build-pet-manifest.mjs 生成
│   ├── tuckGif.ts            # 缩边/睡觉 GIF 的存储与读取
│   ├── TuckGifControl.tsx    # 设置里的缩边动画选择控件
│   ├── TranslationWindow.tsx # 翻译独立窗口
│   ├── UpdatePanel.tsx       # 软件更新面板
│   ├── Messages.tsx          # 消息面板
│   ├── QQMail.tsx / QQNotifications.tsx / WeChatReminders.tsx
│   ├── MediaWaveform.tsx     # 音乐波形
│   ├── useIslandAutomation.ts # 全屏避让 / 待办流转
│   ├── i18n/                 # 中英文国际化
│   └── ...
├── src-tauri/                # Tauri / Rust
│   ├── src/lib.rs            # 原生命令、窗口定位、托盘、注册表自启
│   ├── src/main.rs           # Tauri 入口
│   ├── src/clipboard_history.rs
│   ├── src/media_control.rs  # Windows 媒体会话
│   ├── src/qq_notifications.rs / qq_mail.rs / wechat_reminders.rs
│   ├── src/translation.rs    # 有道智云 v3
│   ├── src/dsh_api.rs        # DSH 本机 API
│   └── src/video_automation.rs  # B 站/抖音自动翻页
├── public/assets/pets/       # 线条小狗 GIF 素材（chars/ 下分 xiaobai、xiaojimao、shared）
├── scripts/
│   ├── build-windows.mjs     # 一键打包脚本（Node 侧逻辑）
│   ├── build-pet-manifest.mjs # 扫描角色素材，生成 petCharacterAssets.generated.ts
│   ├── recover-chat-history.mjs # 把 Codex 会话日志还原成 Markdown
│   ├── release*.mjs          # 发布流水线
│   ├── focusd-agent-*        # AI Agent 状态钩子脚本
│   └── ...
└── docs/                     # 开发文档与发布说明（chat-history/ 存还原的旧对话）
```

素材与形象约定：

- `public/assets/pets/chars/xiaobai|xiaojimao|shared/<动作>/*.gif`，`shared` 是两只同框的共享池，不是角色。
- 新增或替换素材后跑 `node scripts/build-pet-manifest.mjs`，清单是生成文件，不要手改。
- 界面状态到动作目录的映射、动作回退链在 `src/petCharacters.ts`；抱起/转圈/追逐固定用 shared 里的招牌图。

## 常用命令

```bash
pnpm install                # 安装依赖
pnpm tauri dev              # 开发模式
pnpm build                  # 仅前端构建 (tsc + vite)
pnpm tauri build --no-bundle  # 编译 exe
pnpm tauri build --bundles nsis  # 编译 NSIS 安装包
node scripts/build-windows.mjs   # 一键打包（优先 pnpm，兜底 npm）
```

构建需在 Windows 实机执行（目标平台）。Linux 沙箱可以做 `pnpm build`（需先独立安装依赖）和 mini crate 的 `cargo check --target x86_64-pc-windows-msvc`。

## 代码边界

- 前端改动：新增组件放 `src/` 下独立文件，样式添加到对应位置。`App.tsx` 已超过 6300 行，在新文件里添加新功能避免进一步膨胀。
- Rust 改动：所有命令注册在 `src-tauri/src/lib.rs` 的 `generate_handler!` 块。模块分拆在独立文件（`mod` imports at top）。新增 Win32 API 调用时需要确认 `windows` crate features 是否覆盖。
- 构建验证：改完前端跑 `pnpm build`；改完 Rust 至少在我这里跑 `cargo check --target x86_64-pc-windows-msvc`（mini crate 也行），实机再跑完整构建。
- **版本与推送要用户确认**：未经用户明确同意，**不改版本号**（`package.json` / `src-tauri/tauri.conf.json` /
  `src-tauri/Cargo.toml` / README 徽章），**不 `git push`**、**不打 Release**。修 bug、加功能照常做，
  本地构建与本地提交照常；等用户说“发布”再升版本号并推送。
- **发布历史只增不减**：GitHub 上的 Release 与 tag **每个版本都要保留**，不删除、不改写既有 Release；
  本地 `release\` 只维护最新版本产物，旧版本不备份（要留档就以 GitHub Release 为准）。
- **交付前检查**：发版前必须过 [docs/release-checklist.md](docs/release-checklist.md)，并跑
  `powershell -File scripts/verify-release-artifacts.ps1 <产物...>`；它会检查签名状态、调用 Defender 扫描、输出 SHA-256，
  检出威胁或扫描失败时退出码为 1，不能跳过。

## 环境与依赖保护

> 2026-11-20 发生过 pnpm + `node_modules` 一起消失导致构建/发版中断的事故
> （复盘：[docs/incidents/2026-11-20-deps-vanish.md](docs/incidents/2026-11-20-deps-vanish.md)）。
> 完整规则见 [docs/dev-environment-rules.md](docs/dev-environment-rules.md)，以下是必须遵守的硬约束：

- **禁止删除依赖与全局包**：任何脚本或 agent 都**不得**删除 `node_modules`、`pnpm-lock.yaml`、
  `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`（以及 `%LOCALAPPDATA%\node\corepack`、`E:\.pnpm-store`）。
  确需重建时必须由**用户在会话里明确批准**，并在报告里引用批准原文；未批准一律不动。
- **构建/发版脚本只清理本项目产物**：允许 `dist/`、`release/`、`dist-plugins/`、
  `src-tauri/target/release/bundle/`、`.tmp-*`；**禁止**清理依赖、锁文件与全局包。
  `scripts/build-windows.mjs` 现有「回退 npm 前 `rmSync(node_modules)`」分支属于违规实现，
  后续必须改成报错退出（改动单独提交、用户确认）。
- **构建完必须清缓存**（2026-12-04 主人定）：Cargo 构建统一把 `CARGO_TARGET_DIR`、`TEMP`、`TMP`
  放到 `F:\temp` 的独立 `*-target` / `*-cache`，构建或验证一结束即清理；仓库侧只清
  `src-tauri/target/debug`。清理不得动 `node_modules`、锁文件、全局包、git worktree 与 `release/` 产物，
  日志落 `.tmp-build/clean-<timestamp>.log`。细节见 [docs/dev-environment-rules.md](docs/dev-environment-rules.md) 第 3.1 节。
- **清理要可见**：任何清理必须先打印**绝对路径 + 文件数/体积**并要求确认，日志落到
  `.tmp-build/`；禁止新增 `clean:all` / `reset` / `nuke` 这类"万能清空"命令。
- **发版前环境自检**：`node -v`、`pnpm -v`、`node_modules\typescript` 存在性三项必查
  （已加入 [docs/release-checklist.md](docs/release-checklist.md)）。
- **依赖缺失先报告**：发现 pnpm 不在、`node_modules` 为空或缺 `typescript` 时，先把
  `node -v` / `pnpm -v` / `where pnpm` / `Test-Path node_modules\typescript` 的实测结果报告 lead，
  **安装可以（`pnpm install` / `npm install`），删除不行**；换 Node、换包管理器、npm↔pnpm 换布局
  必须先要用户批准。
- **junction 注意**：`E:\Maltese-clean\node_modules` 是指向 `E:\Maltese\node_modules` 的 junction，
  对它递归删除会穿透到主仓；只能删 junction 本身，不得递归删任何 `node_modules`。

## 风格约定

- 沿用项目现有命名与组件结构，品牌色为浅绿 / 浅橙色。
- 用户使用简体中文交流，UI 文案走 i18n（zh-CN / en），新增字符串要在 locales 和 types 里同步。
- **每次提交都同步更新文档**：行为有变化就改 README，细节和实现取舍写进 `docs/`（形象相关写 `docs/pet-characters.md`，聊天写 `docs/pet-chat.md`），发版前补 `docs/releases/vX.Y.Z.md`。
- 提交前验证 tsc 和 cargo check 通过。