# macOS Apple Silicon 内部演示版构建与使用说明（T-69 第一阶段）

本文面向内部测试与项目维护者，说明如何通过 GitHub Actions 手动流水线构建 **macOS Apple Silicon（M 系列）内部演示包**，如何处理首次打开的 Gatekeeper 提示，以及首版对 Windows 专属模块的「支持 / 降级 / 隐藏」边界。

- 基线：`v2.1.1`（提交 `bf3deef`）。**本阶段不改变版本号**（`package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` 仍为 `2.1.1`），后续升版与对外发布须另等老板指令。
- 架构与系统：仅 **Apple Silicon（`aarch64-apple-darwin`）**，最低 **macOS 13.0（Ventura）**。不支持 Intel Mac（未产出 `x86_64` slice）。最低 13.0 的理由是 Vite 7 默认基线对齐 Safari 16（随 macOS 13 首发），且 macOS 13 起窗口与登录项行为更稳定。
- 签名与分发：**ad-hoc（`-`）签名、无 Developer ID 付费证书、不公证（Notarize）**，仅用于内部冒烟体验，不作为对外正式安装包。
- 发布纪律：流水线**只上传 GitHub Actions Artifact**，**绝不创建或修改 Release、绝不打 tag、绝不生成或覆盖 `latest.json`**，Windows 现有 updater 与 NSIS 发版链路完全不受影响。

## 1. 通过 `workflow_dispatch` 手动构建

工作流文件：[`.github/workflows/macos-demo-build.yml`](../.github/workflows/macos-demo-build.yml)，工作流名称 `macos-demo-build`。

触发器**只有** `workflow_dispatch`，不会在 `push`、`pull_request`、`schedule` 或 Release 事件时自动运行；`GITHUB_TOKEN` 权限固定为 `contents: read`（只读），因此 CI 本身也没有权限写仓库、打 tag 或发布 Release。

> 注意：`workflow_dispatch` 要求目标工作流文件已存在于 GitHub 远端仓库的所选 ref（或默认分支可被 Actions 发现）。T-69 开发提交按纪律仅做**本地提交、未 push**；需要构建时请由老板 / owner 决定并先把 `maolouis/t69-macos-demo-212` 分支（或合并后的候选分支）推送到 `maolouis/Maltese`。

### 方式 A：GitHub 网页手动触发

1. 打开仓库 GitHub 页面 → 顶部 **Actions**。
2. 左侧工作流列表选择 **`macos-demo-build`**（若刚 push 新工作流，确认页面已刷新出该工作流）。
3. 点击右侧 **Run workflow** 下拉按钮，`Branch` 选择包含本阶段代码的分支（例如 `maolouis/t69-macos-demo-212`）。
4. 点击绿色 **Run workflow** 按钮开始运行。

### 方式 B：`gh` CLI 手动触发

```bash
gh workflow run macos-demo-build.yml --repo maolouis/Maltese --ref maolouis/t69-macos-demo-212

# 查看最新一次运行并跟踪日志
gh run list --repo maolouis/Maltese --workflow macos-demo-build.yml --limit 5
gh run watch --repo maolouis/Maltese <run-id>
```

### CI 环境与关键步骤说明

- Runner：`macos-latest`，首步硬断言 `uname -m` 为 `arm64` 并打印 `sw_vers`；超时上限 60 分钟。
- 工具链：Node `22`、pnpm `12.16.1`（`pnpm/action-setup@v4`，`run_install: false` 后由 `actions/setup-node@v4` 配好缓存，再执行 `pnpm install --frozen-lockfile`，不改写 `pnpm-lock.yaml`）、Rust `stable`（`dtolnay/rust-toolchain@stable`，安装 `aarch64-apple-darwin` target），并使用 `Swatinem/rust-cache@v2`（仅缓存 `src-tauri` Cargo 构建缓存）。
- 环境变量：`MACOSX_DEPLOYMENT_TARGET: "13.0"`、`APPLE_SIGNING_IDENTITY: "-"`（ad-hoc 签名身份）、`CARGO_TERM_COLOR: always`。不配置任何 Apple 证书、公证或 updater 签名密钥 Secret，因此 bundler 不会尝试调用 `notarytool` 或做 updater minisign 签名。
- 构建命令（**不用** `pnpm build:installer`，它写死了 Windows `--bundles nsis`；也**不用** `tauri-action` 以免自动生成 Release / `latest.json`）：

  ```bash
  pnpm exec tauri build \
    --target aarch64-apple-darwin \
    --bundles app,dmg \
    --ci \
    --config '{"bundle":{"createUpdaterArtifacts":false,"macOS":{"signingIdentity":"-","minimumSystemVersion":"13.0","hardenedRuntime":false}}}'
  ```

  - `beforeBuildCommand` 会自动执行 `pnpm build`（`tsc && vite build`），CI 在构建前还额外跑了一次 `node scripts/verify-architecture.mjs`。
  - `--config` 只在本次 CI 命令行内存中合并覆盖配置，**不修改磁盘上的 `tauri.conf.json`**（仓库文件里的 `bundle.targets` 仍为 `["nsis"]`，保证 Windows 本地构建不变）：
    - `createUpdaterArtifacts: false`：确保不生成 `.app.tar.gz` updater 包，避免因缺少 updater 签名私钥失败。
    - `signingIdentity: "-"`：显式使用 ad-hoc 签名，避免 Apple Silicon 对无签名二进制判「已损坏」。
    - `hardenedRuntime: false`：仅对本次 ad-hoc 包覆盖。ad-hoc 签名没有 Apple Team ID，若叠加 Hardened Runtime 的库校验，容易限制 `.app` 内嵌框架/动态库加载；正式 Developer ID 包（S6）仍保持默认 `hardenedRuntime: true` 与公证。
    - 未传任何已废弃的签名跳过参数；ad-hoc 签名由 Tauri bundler 正常执行 `codesign -s -` 完成。
- 构建后 CI 自检门禁（任一失败即终止，不上传坏包）：
  1. `test -d .../bundle/macos/Maltese.app`；
  2. `codesign --verify --deep --strict --verbose=2 Maltese.app` 校验签名完整；
  3. `lipo -info` 打印 `Contents/MacOS/` 主二进制架构，并用 `plutil` 断言 `Info.plist` 的 `LSMinimumSystemVersion == 13.0`；
  4. 用 `find ... -name '*.tar.gz'` 配合 `test -z` 硬断言目录下**没有**意外产出的 `.tar.gz` updater 包，并列出最终 DMG。
- 产物打包与上传：
  - 用 `ditto -c -k --sequesterRsrc --keepParent` 把 `Maltese.app` 打成 zip（保留 `.app` 内符号链接、可执行权限和资源分支，**不要用普通右键压缩**代替），同时复制 `.dmg` 到同一临时目录并生成 `SHA256SUMS.txt`。
  - 通过 `actions/upload-artifact@v4` 上传为名为 **`maltese-macos-demo-aarch64`** 的 Actions Artifact，`if-no-files-found: error`，`compression-level: 0`（dmg/zip 已压缩，避免重复压缩耗时），保留 **14 天**。

## 2. 下载、安装与首次打开 Gatekeeper 解除

### 2.1 下载与哈希核对

1. 在 Actions 对应成功运行页的底部 **Artifacts** 区域下载 `maltese-macos-demo-aarch64`，解压后得到：
   - `Maltese_*.dmg`（拖拽安装镜像，文件名形如 `Maltese_2.1.1_aarch64.dmg`，以实际产物为准）；
   - `Maltese-aarch64-adhoc.app.zip`（已打包好的应用本体压缩包）；
   - `SHA256SUMS.txt`。
2. 在终端进入解压目录核对完整性：

   ```bash
   shasum -a 256 -c SHA256SUMS.txt
   ```

   两行都应输出 `OK`。

### 2.2 安装到「应用程序」

- **使用 `.dmg`**：双击挂载 `.dmg` → 把 `Maltese.app` 拖进 `/Applications`（应用程序）文件夹 → 在 Finder 侧边栏推出磁盘镜像。
- **使用 `.app.zip`**：双击解压（或终端 `ditto -x -k Maltese-aarch64-adhoc.app.zip /tmp/maltese-extract`）得到顶层 `Maltese.app` → 移入 `/Applications`。
  若终端解压到 `/tmp` 等临时目录直接运行，路径不在应用目录时后续自启/权限行为与正式安装不一致；**请统一放到 `/Applications/Maltese.app` 后再打开测试**。

### 2.3 Gatekeeper 解除（三选一，按推荐顺序）

ad-hoc 包通过浏览器或 GitHub 下载到另一台 Mac 时会带有 `com.apple.quarantine`（隔离）扩展属性，macOS 无法验证 Developer ID 开发者身份，会拦截首次打开。本机从浏览器下载后按下面方式之一放行：

1. **右键「打开」（推荐）**：在 Finder 的 `/Applications` 中，右键（或按住 `Control` 点按）`Maltese.app` → 选「打开」→ 弹出的确认框里再点「打开」。首次放行后，后续双击可直接启动。
2. **隐私与安全性「仍要打开」**：若已经双击并弹出「无法打开“Maltese”，因为 Apple 无法检查其是否包含恶意软件」等提示且没有「打开」按钮，打开 **系统设置 → 隐私与安全性**，向下滚动到「安全性」一节，点击 **「仍要打开」**，再按 Touch ID 或输入开机密码确认。
3. **命令行清除隔离属性（仅内部测试者兜底）**：确认包来源是本项目官方 CI 且哈希核对通过后，针对确切安装路径执行：
   ```bash
   xattr -cr /Applications/Maltese.app
   codesign --verify --deep --strict /Applications/Maltese.app
   ```
   第一行仅清除这一个 App 的隔离/下载来源属性，第二行确认签名结构完好。**不要对来路不明的软件随意执行 `xattr -cr`**。

若提示「**“Maltese”已损坏，无法打开**」：
- 先确认安装的是 CI 产出的 `.dmg` 或 `ditto` 打出的 zip 解压结果（普通压缩工具直接压 `.app` 目录可能丢符号链接或权限导致签名失效）。
- 若是在 Mac 本机自行 `cargo`/`tauri` 编译拷贝的包出现该提示，通常是没有完成 ad-hoc 重签；在本机执行 `codesign --force --deep --sign - /Applications/Maltese.app` 后再右键「打开」。CI 流水线已内置 ad-hoc 签名与 `codesign --verify --deep --strict` 门禁，CI 包正常不会走到这一步。

## 3. ad-hoc 包的已知限制（测试前必读）

1. **没有 Developer ID 身份与公证**：换机器或重新下载后每次都要过一次 Gatekeeper 放行；不能做对外公开内测包。对外内测与正式分发需要 S6 阶段的付费 Apple Developer Program（$99/年）、由 Account Holder 创建的 `Developer ID Application` 证书、`notarytool` 公证与 `stapler` 贴票。
2. **Keychain（钥匙串）重复授权或换包后需重存 API Key**：ad-hoc 签名没有稳定 Team ID，每次 CI 重新构建或覆盖替换 `.app` 后，二进制的 `cdhash` 都会变化。macOS 钥匙串条目按应用签名信任访问控制，因此：
   - 用**同一构建包**测试时，保存聊天 API Key / QQ 邮箱授权码后重启应能直接读取（若 macOS 弹一次钥匙串访问确认，勾选「始终允许」即可）；
   - **换新构建包覆盖安装后**，旧钥匙串条目可能反复弹「允许访问」甚至读取失败，表现为需要重新输入一次 API Key。这是 ad-hoc 签名机制的预期现象，不是 Keychain 代码坏了。正式 Developer ID 签名包因 Team ID 稳定不会有这个问题。
3. **自动更新（updater）不在本次演示链路内**：
   - CI 显式 `createUpdaterArtifacts: false`，不产出也不上传任何 updater 升级包，绝不生成或修改 `latest.json`，也绝不触发 Release 流程。线上 `latest.json` 与 Windows 客户端检查更新完全不受这条流水线影响。
   - 仓库 `tauri.conf.json` 中现有的 `plugins.updater` 配置保持原样（且 `pubkey` 原本为空），ad-hoc 包没有官方签名升级源可用。**请勿在演示包里依赖应用内「检查更新」来升级 Mac 版**；要换演示版本时，先 `Cmd+Q` 或从托盘正常退出 Maltese，再用新 Artifact 的 `Maltese.app` 覆盖 `/Applications/Maltese.app`。
4. **私有 API 边界**：`tauri.conf.json` 设置了 `app.macOSPrivateApi: true` 并在 `Cargo.toml` 启用了 `tauri` 的 `macos-private-api` feature，用于 macOS 透明无边框窗口效果。该配置适用于直接分发的 `.dmg` 内部包，**不适用于 Mac App Store 上架**（App Store 禁止私有 API）。
5. **macOS 原生系统通知**：首版桌面消息提醒只保留跨平台 QQ 邮箱与本地气泡，不启用 Windows QQ/微信通知监听；若后续扩展 macOS 原生通知权限，ad-hoc 包的系统通知授权稳定性不如 Developer ID 签名包（属已知系统行为）。
6. **豆包 CLI 多账号隔离不启用**：T-69 只实现跨平台兼容底座，macOS 上**不使用**为 Windows 豆包插件新增的多账号独立配置目录隔离与快速切换逻辑。豆包 CLI 对话通道仅使用本机默认 CLI 配置目录与默认登录账号。

## 4. 数据目录、自启与路径安全

- **默认数据根目录**：`~/Library/Application Support/com.maolouis.maltese`。
  - 与 `tauri.conf.json` 的 `identifier`（`com.maolouis.maltese`）一致，因此 `assetProtocol` 中的 `$APPDATA/pet-gifs/**`、`$APPDATA/plugins/**`、`$APPDATA/sounds/**` 资源作用域在默认目录下天然覆盖。
  - **绝不写入 `.app` 包内**，也不使用 `$TMPDIR` 作为默认数据根目录（避免重启/清理后丢待办与设置）。
- **环境变量覆盖 `MALTESE_DATA_DIR`**：
  - 例如从终端带环境变量启动：
    ```bash
    export MALTESE_DATA_DIR=/Users/you/MalteseData
    /Applications/Maltese.app/Contents/MacOS/maltese-assistant
    ```
    （可执行文件名以 `Contents/MacOS/` 下实际文件为准；由于 Finder 图标双击不继承 shell 环境变量，日常固定自定义目录建议从带该环境变量的启动脚本启动，且只做测试用。）
  - 校验规则（`src-tauri/src/paths.rs`）：只接受 `/` 开头的绝对路径；拒绝相对路径与任何路径段为 `.app` 的路径，防止把数据写进应用包内部破坏签名或在覆盖安装时丢失。
  - 注意：若自定义到非默认数据根目录，读取目录内宠物 GIF/插件资源时 `$APPDATA` 静态资源作用域仍指向默认 Application Support 目录，自定义目录下的本地资源加载能力以真机验证为准。
- **回退目录**：最终解析出的数据根目录（无论是默认 Application Support 目录、引导文件目录，还是合法的 `MALTESE_DATA_DIR` 覆盖目录）只要创建失败或实测不可写，都会回退到同级目录 `~/Library/Application Support/com.maolouis.maltese-fallback`（见 `src-tauri/src/paths.rs` 的 `data_root()`）。macOS 分支不做旧目录改名迁移（`migrate_if_needed` 在非 Windows 返回 `None`）。
- **单实例锁**：`instance_lock` 与 Tauri single-instance 均跨平台可用，锁文件位于数据目录中；第二个实例启动只唤回已有实例，不会开出两只独立小狗。
- **开机自启**：`startup_env.rs` 的 macOS 分支通过 `~/Library/LaunchAgents/` 下的 LaunchAgent plist 实现（检查 `RunAtLoad` 与可执行路径，原子写入 plist）。设置页「开机自启动」开关保留可用，也可在 macOS「系统设置 → 通用 → 登录项与扩展」查看/移除。
- **Keychain 存储**：`Cargo.toml` 中 `keyring` 配置为 `default-features = false, features = ["v1"]`，macOS 上使用系统 Keychain 后端存取 API Key / 授权码（不再依赖 Windows 凭据管理器后端）。

## 5. 模块支持矩阵（支持 / 降级 / 隐藏）

原则：Mac 界面上尽量**不展示**点击后只会报「Windows API 不支持」的按钮或页签；同时后端 `#[cfg(not(windows))]` stub 仍保留同名 `#[tauri::command]`（纵深防御），直接调用时返回明确的**中文错误**或清晰的 `available: false` / `enabled: false` 状态，**不 panic、不伪造开启成功**。前端能力开关集中在 `src/platformCapabilities.ts`（运行时默认读取 `navigator` 判定 macOS；Node 测试或无 `navigator` 环境下 `isMac` 恒为 `false`，保证 Windows 行为不变）。

### 5.1 支持（核心闭环保留）

| 模块 | Mac 首版表现 |
| --- | --- |
| Web 桌宠常驻 | `transparent: true` + `macOSPrivateApi` 透明无边框置顶主窗（640×540，`alwaysOnTop`、`skipTaskbar`），线条小狗 GIF 正常播放；Web 渲染，无 D2D 原生层。 |
| 窗口拖动、贴边缩边与几何持久化 | 支持基础拖动与缩边/展开交互，窗口位置记忆与几何记录继续工作；复杂 Win32 扩展样式不做模拟。 |
| 菜单栏托盘与退出 | 菜单栏 NSStatusItem 托盘菜单可用；`native_pet_lifecycle::shutdown_ready` 在非原生分层窗口模式下立即放行，托盘「退出」/`Cmd+Q` 正常退出不留后台僵尸。 |
| 关闭行为 | 拦截主窗 `CloseRequested`（`prevent_close()` + `hide()`），`Cmd+W` 或关窗只隐藏主窗不杀进程；隐藏后可通过托盘菜单或全局唤醒热键唤回。 |
| 核心唤醒 / 收起全局热键 | 新增 `src-tauri/src/macos_hotkey.rs`（Carbon `RegisterEventHotKey` + `InstallEventHandler` FFI，不依赖额外 npm/cargo 热键插件），支持设置快捷键、清空、重复注册幂等、冲突失败回滚与中文错误提示。非 Windows 的热键模块初始化统一接入该模块。 |
| 聊天（API 通道） | 自定义 API Base URL + API Key 流式聊天、历史持久化、Keychain 存 Key；`dsh_api` 本机回环与 CORS 白名单包含 `tauri://localhost`（macOS WKWebView 生产 origin）。**T-45 非回环地址强制 `https://` 保持不变**。 |
| 待办与气泡提醒 | 待办增删改查、本地持久化、小狗气泡提醒保留。 |
| 插件中心基础 | `plugin_store` / `plugin_package` 安装、卸载、启停、权限审批保留；`ui: "host"` 或第三方 HTML 插件页签通过 `PluginTabPage` 加载；**T-49 sandbox / CSP / 停用与完整性强制校验 100% 不放宽**；**T-67 不写回 `assets/pets`** 不变。非 Windows 插件子进程回收走 POSIX `process_group(0)` 与进程组信号回收。 |
| 手动翻译窗口 | 独立翻译窗可打开、关闭后隐藏（跨平台 `CloseRequested` 处理）；手动输入文本调用有道智云（`native-tls`）翻译可用。 |
| 输入框原生粘贴 | 聊天输入框内用户主动 `Cmd+V` 粘贴文本/图片可用（WKWebView 原生粘贴能力保留）。 |
| 手动 URL / 自定义快捷项 | 快捷面板手动添加的网页 URL 等跨平台项可用（通过系统打开方式打开网页）。 |

### 5.2 降级（保留入口但能力受限，或作为实验项）

| 模块 | 降级方式与边界 |
| --- | --- |
| 全局热键录制显示标签 | 前端/Win32 标签里的 Win 修饰位（Win32 `MOD_WIN = 0x0008`）在 `carbon_modifiers()` 中映射为 Carbon 的 `CMD_KEY = 0x0100`（`Cmd` 键）；`Ctrl` 修饰位则映射为 Carbon `CONTROL_KEY`（Control 键）而非 `Cmd`。在设置页录制 `Cmd` 时前端字符串仍显示为 `Win+...`（底层映射为 Command 键位，功能对应 Cmd），因此含 `Ctrl` 的快捷键在 Mac 上按 Control 而非 Command。与系统快捷键冲突时后端返回中文错误。Dock 图标点击重新唤回（`RunEvent::Reopen`）首版未专门接线，需真机验证 Dock 行为，当前隐藏后请用托盘或热键唤回。 |
| 有道翻译划词 | 翻译全局热键触发只打开翻译窗口，**不模拟 `Cmd+C` 划词复制取词**（避免要求辅助功能 Accessibility 权限与后台监听键盘）。 |
| 豆包 CLI 聊天通道 | 仅使用 Mac 本机已安装且默认路径/默认账号的豆包 CLI（不启用多账号配置目录隔离）；CLI 路径探测与 `doubao login` 拉起在 macOS 的兼容性需真机验证；异常或不可用时按错误提示切回 API / 本地模型通道。 |
| QQ 邮箱提醒 | 邮件拉取协议跨平台（`qq_mail.rs`），授权码可存 Keychain，设置中手动开启可用。**默认关闭自动轮询，作为实验项保留**，气泡提醒时机在 Mac 待真机验证。 |
| `douyin-open-cli`（抖音运营插件） | 插件中心列表保留（Beta）与只读/提案确认代码链路保留，但**隐藏一键安装 CLI 按钮**，改为提示在终端按官方指南手动安装 CLI 到 `PATH` 或 `~/.local/bin/douyin-open-cli`。Mac 上 CLI 可执行文件路径自动探测与评论提案流程需真机验证；**T-61 旧写路径封禁与评论二次确认提案链 100% 不变**（AI 只能提提案，写操作仍需确认卡确认）。 |
| 关系插件 `relation` | 保留入口（Beta，不在 Windows 专属隐藏列表内），需配置可达的 `https://` 端点并验证 Web 模式互动；旧的 `relationship` 页签继续按原规则过滤。 |
| 快捷面板应用列表 | 后端 Windows 快捷方式扫描在非 Windows 返回空结果，不触发 macOS「访问桌面/文稿文件夹」TCC 隐私弹窗；Windows `.exe` / `.bat` / `.ps1` 启动不适用，请使用手动 URL 快捷项。 |
| 全屏避让 | 关闭 Windows 前台全屏窗口轮询，设置页「全屏时」开关组隐藏并显示说明：macOS 全屏 App 独占独立 Space，Web 桌宠不进入全屏 Space 即天然不遮挡全屏内容。跨普通桌面 Space 的跟随表现需真机验证。 |
| Agent 状态面板 | Agent 钩子「一键安装」按钮隐藏；Agent 状态展示面板保留显示（Windows `.ps1`/`.cmd` 钩子脚本未在 Mac 自动安装）。 |

### 5.3 隐藏（Mac UI 不展示，后端提供中文错误或不可用状态）

| 模块 | 前端隐藏与后端兜底行为 |
| --- | --- |
| 原生分层小狗窗口（D2D / DirectComposition） | `supportsNativePetRenderer=false`；仅使用 Web 透明置顶窗，后端非 native 生命周期直接就绪。 |
| 音乐控制与 SMTC 媒体会话 | 内置 `music` 页签与音乐面板隐藏，`refreshMediaState` / `refreshAudioLevel` 轮询跳过 `get_media_state` / `get_audio_level`。`supportsAppleScriptMusicControl=false`（首版**未实现** AppleScript 控制“音乐”App，不伪造播放状态）；后端 `media_control` stub 查询返回 `available: false, playback_status: "unavailable"`，控制/音量/进度返回中文 `Err`，不弹系统报错。 |
| 小狗刷视频（内置浏览器与自动翻页） | `supportsVideoBrowser=false`：插件中心卡片、主 Tab `plugin:video-automation`（即使旧偏好里开启或存在）、气泡「看视频」兜底按钮（含旧 payload `availablePages` 未传的情况）、主浮层回退「看视频」入口全部关闭/隐藏；`useVideoCommentIntegration` 的 `pluginEnabled` 强制为 `false`，不触发视频情绪与评论提案轮询；直接渲染插件页前还会经过 `isPluginSupportedOnPlatform` 拦截。后端视频窗口操作返回中文不支持 `Err`。 |
| Orca Monitor | 插件中心卡片、页签与 `open_plugin_window("orca-monitor")` 自动打开隐藏/拦截；`useOrcaBubbleNotifications` 在 Mac 停止每 30 秒轮询 `orca_notifications`，不再后台尝试调用 Orca CLI。 |
| 桌面台球 `billiards` | 加入 `WINDOWS_ONLY_PLUGIN_IDS`：插件中心与页签不展示；后端桌面游戏接口返回 `available: false` / 中文不支持原因，不会伪造桌面游戏状态。 |
| 桌面图标显示 / 隐藏开关 | `SettingsWindow` 中「显示桌面图标」开关隐藏；后端 `desktop_icons` stub 查询返回 `available: false`，修改返回中文 `Err`（绝不改用 `defaults write` + `killall Finder` 重启 Finder 的粗暴替代）。 |
| QQ 消息通知与微信提醒监听 | 消息面板只显示「QQ 邮箱」（即使旧 `messageSource` 为 `"qq"`/`"wechat"` 也自动回退到 QQ 邮箱，默认 `messageSource` 在 Mac 为 `"qqMail"`）；`QQNotificationControls` / `QQNotificationPanel` / `WeChatReminderControls` / `WeChatReminderPanel` 在 Mac 直接返回 `null`；独立设置窗口中「QQ 消息提醒 / 打开权限设置」「微信提醒 / 开启」两行隐藏；`useQQNotifications` / `useWeChatReminders` 后台订阅停用。后端 stub 查询返回 `enabled: false, status: disabled` 与原因；**开启（`enabled: true`）返回中文 `Err`，不伪造开启成功**，关闭为真实空操作 `Ok`；打开 QQ/微信客户端按钮若被外部直接调用，在 Mac 通过 `/usr/bin/open` 尝试拉起 `/Applications/QQ.app` / `WeChat.app`（未安装返回中文 `Err`）。 |
| 剪贴板历史与剪贴板气泡 | 内置 `clipboard` 页签隐藏、岛内「剪贴板新增内容用气泡提醒」开关隐藏；`refreshClipboardHistory` 首行早退跳过 `get_clipboard_history` 调用，后端后台剪贴板监听在 Mac 不启动（不触发 macOS 后台频繁读剪贴板隐私提示）。聊天框 `Cmd+V` 原生粘贴不受影响。 |
| Bongo 趴键盘按键反馈与跟随鼠标小狗 | 「Bongo 模式」开关及大小/透明度/镜像等子设置、「跟随鼠标」开关及跟随宠大小在独立设置窗口与岛内设置中全部隐藏（依赖 Windows 全局按键轮询与桌面跟随窗口）；后端 `get_pressed_keys` 返回空列表，`sync_cursor` 强制隐藏跟随窗并安全返回。实例联动 `petLinkage` 默认关闭，不影响主小狗本体互动。 |
| 前台应用与窗口标题观察（`get_active_activity`） | 岛内「偷偷观察你（写代码 / 写文档 / 开会 / 看视频时陪你说一句）」开关隐藏；4 处前端轮询 `get_active_activity` 全部加 `supportsForegroundActivity` 判断跳过，不读取前台进程名或窗口标题。定时主动聊天仍可按间隔运行（状态类型自然落到 `other` 分支）。 |
| 快捷方式自动识别与扫描目录设置 | `SettingsWindow`「自动识别快捷方式」开关、「快捷方式扫描目录」输入框隐藏（`.lnk` / 开始菜单扫描仅适用 Windows）。 |
| 豆包 CLI `icacls` ACL 修复复制按钮 | 豆包 CLI 安装/登录引导卡中的「复制修复命令」按钮在 Mac 隐藏；聊天错误条遇到 `storage-doubao` 动作时在 Mac 改为「重新检测」动作而非复制 Windows `icacls "%LOCALAPPDATA%\..."` 命令。Rust 诊断字符串本身按 T-43 契约保留不动。 |
| Computer Use 桌面操作 | `supportsComputerUse=false`（仅平台能力声明）；Windows 侧 **T-58 关闭状态与安全红线完全不改变**，Mac 编译只包含跨平台纯逻辑子模块，Win32 执行子模块全部 `#[cfg(windows)]` 门控。 |

## 6. Windows 零回归与安全红线说明

1. **依赖门控**：`src-tauri/Cargo.toml` 将 `windows`、`webview2-com`、`windows-future` 移入 `[target.'cfg(windows)'.dependencies]`（保留 `Win32_System_JobObjects` 等原有 feature 字符串与 Windows `dev-dependencies`），`Cargo.lock` 保持无改动，`keyring` 仅整理为跨平台 `v1` feature 并在 macOS 启用 `tauri/macos-private-api`（Tauri 内部按 macOS cfg 生效，Windows `cargo check --locked --offline --lib` 实测通过）。
2. **模块门控与 stub**：所有 Win32 API、`std::os::windows`、`webview2_com` 调用均包在 `#[cfg(windows)]` 内；非 Windows 走 `src-tauri/src/platform_stubs/` 下同名 stub 或模块内 `#[cfg(not(windows))]` 分支。模块名与命令名对齐，不改变 Windows 侧模块与函数签名。
3. **前端能力表**：`src/platformCapabilities.ts` 在 Node 测试环境或 Windows `navigator.platform`（`Win32`）下 `detectPlatformKind` 返回 `"windows"`，`isMac=false`，`buildTabs` / `selectUiTabPlugins` / `petBubblePages` / 设置页开关 / 轮询条件全部走原分支。既有 `App.tsx` 行数与 `git diff --numstat` 预算约束（相对 `38ffa0b8` 净增 ≤ 30、总行数 ≤ 8448）均满足。
4. **安全红线 100% 保留**：
   - **T-58**：computer use 默认关闭与策略/审批逻辑未放宽（Windows 编译单元与策略测试通过）；
   - **T-61**：抖音旧直写评论路径封禁与提案确认流未改动；
   - **T-62 Strict**：Strict 模式约束未改动；
   - **T-67**：宠物素材运行时不写回 `assets/pets` 约束未改动；
   - **T-49**：第三方插件 iframe `sandbox` / `CSP`、停用状态与安装包完整性/哈希门禁未改动；
   - **T-45**：自定义接口非回环强制 `https://` 校验未改动。

## 7. 本地验证矩阵与已知预存失败基线

本阶段在 Windows 开发机完成了以下验证（日志与辅助脚本保留在仓库外的 `F:\temp\maltese-dev-t69-20261223\`）：

| 验证项 | 结果 |
| --- | --- |
| 前端类型检查 `tsc --noEmit` | 通过（exit 0，0 error） |
| 架构与行数预算 `node scripts/verify-architecture.mjs` | 通过（exit 0；`App.tsx` 行数、其他模块 ≤900 行预算与无反向依赖检查全过） |
| `App.tsx` 行数预算测试约束 | 通过（相对 `38ffa0b8` 净增 ≤ 30、相对 `6caf964` 约束及 `≤8448` 总预算均通过 `item130-track2` / `orca-monitor-cli` 测试） |
| 全量 Node 单测（`tests/*.test.mjs` 显式文件列表，共 102 个文件） | **100 个文件全部通过**（含全部源码契约测试与新增 `tests/macos-platform-capabilities.test.mjs` 6/6）；其余 2 个文件各有 **1 个**基线预存失败用例，已用 `git archive bf3deef` 纯净导出并按 `core.autocrlf=true` 转 CRLF 做基线对照，确认在基线产生**完全相同**的断言失败（详见下方基线说明） |
| Windows `cargo check --locked --offline --lib`（`CARGO_TARGET_DIR` 指向 `F:\temp\...`） | 通过（exit 0） |
| 模拟 macOS cfg 下 `cargo check --locked --offline --lib` 与 `--lib --tests` | 通过（exit 0；通过脚本在 F:\temp 隔离构建树中把 `windows`/`target_os="macos"`/`unix` cfg 求值重写后编译，验证所有 `not(windows)` 分支、stub、`macos_hotkey.rs` FFI 与单测代码类型正确） |
| macOS 模块可达性与 Win32 引用静态审计 | 通过：token 级解析 `mod`/`#[path]` 与 `#[cfg]` 属性栈，确认 140 个在 `macos` target 下可达的 `.rs` 文件 0 个未解析 `mod`、0 处可达 `windows::` / `webview2_com` / `windows_future` / `std::os::windows` 引用（弥补「Windows 宿主即使模拟 cfg 也会激活 Cargo Windows target 依赖」的盲区） |
| Rust 相关单测（测试 exe 经 `mt.exe` 嵌入 Common Controls v6 清单后运行） | `paths::tests::` 9/9（含 macOS 默认目录与 `MALTESE_DATA_DIR`/`.app` 安全规则纯函数测试）、`plugins::` 17/17、`plugin_package::` 17/17、`plugin_store::` 14/14、`native_pet_window` 17/17、`native_pet_lifecycle` 17/17、`agent_permission::tests::` 33/33（单线程、系统默认 `TEMP` 下）、`computer_use` 根模块安全/策略/网络/代理子集 11/11 等全部通过 |
| GitHub Actions YAML 解析 | 通过（隔离目录安装 PyYAML 6.0.5，未污染全局 Python；验证触发器仅 `workflow_dispatch`、`permissions: contents: read`、无 updater 密钥、`--config` JSON 可 `json.loads` 且字段正确） |

**本机预存失败（非本次改动引入，已与纯净基线对照核实）**：

- `tests/pet-sticker-packs.test.mjs`（17 用例中 16 过 1 失败）：`S0 contract docs, command registration and fallback wiring exist` 的源码正则硬编码 `\n`，本机工作树 CRLF 行尾导致不匹配；相关 `.rs` 文件与测试文件本身相对 HEAD 零改动，纯净 `git archive bf3deef` + CRLF 对照运行结果同为 **16 过 1 失败**、同一正则断言报错。
- `tests/plugin-manifest-v2.test.mjs`（8 用例中 7 过 1 失败）：`official v1 plugins keep compatibility...` 用例硬编码正则 `/"version": "2\.1\.0"/`，与当前插件清单版本不符；纯净 `git archive bf3deef` 对照运行结果同为 **7 过 1 失败**、同一正则断言报错。本阶段**未修改任何既有测试断言来放宽要求**。
- `src-tauri/src/computer_use/` 子目录 19 个用例：报 `protected_root_unavailable`（Windows DACL 需要父目录对 Authenticated Users 授予 modify 权限的本机环境限制）。已通过 `git status` 确认 `src-tauri/src/computer_use/` 子目录**零文件改动**；安全策略/网络/代理核心子集 11/11 通过。

> **尚未在本地完成的事**：本机是 Windows x64，没有 macOS SDK 与 Apple Silicon linker，无法在本机真实交叉链接出 `aarch64-apple-darwin` 二进制。真实 macOS SDK 编译、`tauri build` 打包、ad-hoc `codesign` 和运行表现必须由下方 CI 与 Apple Silicon 真机完成验证。

## 8. Apple Silicon 真机验收清单（拿到 CI 包后逐项打勾）

建议准备 **1 台 Apple Silicon Mac（M1 及以上，macOS 13+ 或最新 macOS）**：

### 8.1 安装、签名与 Gatekeeper
- [ ] `shasum -a 256 -c SHA256SUMS.txt` 校验通过。
- [ ] `codesign -dv --verbose=4 /Applications/Maltese.app` 显示 `Signature=adhoc`（或 flags 含 adhoc），`lipo -info /Applications/Maltese.app/Contents/MacOS/*` 显示 `arm64`。
- [ ] 首次双击被 Gatekeeper 拦截后，按「右键打开」或「隐私与安全性 → 仍要打开」可正常启动，不出现无法绕过的「已损坏」死局。

### 8.2 窗口、桌面常驻与退出
- [ ] 小狗主窗背景透明（无白底/黑边矩形框）、边框圆角与阴影表现正常（重点验证 `macOSPrivateApi` 生效）。
- [ ] 小狗始终置顶于普通桌面窗口之上；Retina 屏与多显示器切换时位置与点击命中区域正常（不出现点了没反应或偏移半格）。
- [ ] 拖动小狗顺畅，拖到屏幕边缘缩边/鼠标靠近展开正常。
- [ ] 切到另一个普通桌面 Space，小狗按预期跟随或可见；打开一个进入全屏 Space 的视频/播放器 App，小狗**不遮挡**全屏内容；退回桌面小狗仍在。
- [ ] 按 `Cmd+W`：主窗隐藏但 Dock/托盘进程还在；用托盘菜单或唤醒热键能把小狗重新唤出（同时记录点击 Dock 图标能否唤回的实际表现，供后续补 `RunEvent::Reopen`）。
- [ ] 菜单栏托盘图标显示正常，菜单项可点；点托盘「退出」或按 `Cmd+Q` 后 `ps aux | grep -i maltese` 无残留进程；重启 Mac 或重新打开后不报「实例已运行」单实例卡死（含 `kill -9` 强杀后再启动场景）。
- [ ] 双击启动第二个实例不会开出第二只小狗，而是唤回已有窗口。

### 8.3 自启与全局热键
- [ ] 在设置里打开「开机自启动」后，`~/Library/LaunchAgents/` 下生成对应 plist，且「系统设置 → 通用 → 登录项与扩展」可见；注销重登后小狗自动启动且不主动弹大面板；关闭开关后 plist 移除。
- [ ] 默认唤醒/收起全局热键在其他 App 前台时按下能唤出/收起小狗，不抢占系统 `Cmd+Space` 输入法切换。
- [ ] 在设置里录制新的含 `Cmd` 组合键：界面标签可能显示为 `Win+...`，实际按下 `Cmd+...` 能触发；改成空快捷键可清除；绑定与系统冲突的组合键时给出中文错误提示且不破坏旧快捷键。

### 8.4 聊天、Keychain、待办与数据目录
- [ ] 配置 API Base URL 与 API Key 发起流式对话正常；自定义非回环 `http://` 地址被拦截提示改用 `https://`（T-45 验证）。
- [ ] 保存 API Key 后完全退出并重新打开**同一个构建包**，无需重新输入 Key 即可对话（换另一轮 CI 构建包测试时，记录钥匙串是否弹授权或需重存一次 Key，与 ad-hoc 预期一致）。
- [ ] 新增/勾选/删除待办，重启后数据仍在，到点气泡正常弹出。
- [ ] 确认数据文件落在 `~/Library/Application Support/com.maolouis.maltese` 下，`.app` 包内部（`/Applications/Maltese.app/Contents/`）没有任何运行期新增写入文件（`codesign --verify --deep --strict` 在运行几天后依然通过即是有力证据）。
- [ ] 终端带 `MALTESE_DATA_DIR` 指向合法 `/tmp/...` 之外的测试绝对路径（如 `/Users/<你>/MalteseDataTest`）启动，确认数据写到新目录；设为相对路径 `foo/bar` 或 `/Applications/Maltese.app/Contents/Resources/data` 时确认被拒绝并回退到安全目录。

### 8.5 插件、翻译与降级/隐藏核验
- [ ] 插件中心可安装一个纯前端示例插件包（非 Windows 专属插件），权限审批弹窗正常，页签可打开/停用/卸载；第三方 HTML 插件 iframe 的 `sandbox` 属性与 CSP 限制未被放宽（T-49）。
- [ ] 若测试带子进程的插件，停用后 `ps` 查不到残留子进程（POSIX 进程组回收验证）。
- [ ] 打开翻译窗口手动输入文本翻译成功；关闭翻译窗后进程不退出，翻译热键只打开窗口、不触发模拟复制。
- [ ] 在聊天输入框按 `Cmd+V` 粘贴文本正常；确认主 Tab 与气泡里**看不到**音乐、剪贴板、刷视频、Orca Monitor、桌面台球入口；消息面板只有「QQ 邮箱」来源；设置里看不到桌面图标、跟随鼠标、Bongo、偷偷观察你、快捷方式自动扫描、全屏轮询与 Agent 钩子一键安装开关。
- [ ] QQ 邮箱在设置里手动开启（填授权码）能拉取邮件（实验项，记录轮询间隔与气泡表现）。
- [ ] （纵深防御抽查）在主窗 devtools 里执行 `__TAURI__.core.invoke('set_desktop_icons_visible', { visible: false })` 或视频打开命令，确认 Promise reject 返回**中文不支持原因**而进程不崩溃、不闪退；执行 `set_qq_notifications_enabled`（开启 `enabled: true`）确认返回错误 `Err` 而不是伪造 `enabled: true`。
