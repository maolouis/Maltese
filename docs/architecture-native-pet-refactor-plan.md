# Maltese 渐进式混合原生架构重构工程方案（Native Pet + On-Demand WebView2）

- **文档版本**：v1.0（架构审查与分阶段落地基准）
- **基线分支 / Commit**：`maolouis/fix-startup-webview` @ `678fba5`（含 `486f502` 串行建窗锁与 WebView2 恢复修复）
- **设计角色**：Carbon（架构设计与框架重构）

> **2026-12-14 主人拍板**：Phase 2（原生桌宠 + 按需 WebView2）纳入 **2.1.0**，同时修展开面板离桌宠过远的间距问题；对应 `docs/TODO.md` T-59 / T-60。
- **参考文档**：
  - `docs/diagnostics/startup-autostart-and-webview-recovery.md`
  - `docs/diagnostics/test-report-startup-webview.md`（Hydrogen 二轮实测基线）
  - `docs/architecture.md` / `docs/geometry-architecture.md`
  - `docs/pet-interactions.md` / `docs/pet-multi-monitor.md` / `docs/pet-characters.md` / `docs/fullscreen-avoid.md`
  - `scripts/verify-architecture.mjs` / `scripts/verify-parity.mjs` / `scripts/verify-single-exe.mjs` / `scripts/verify-packaging.mjs` / `scripts/verify-build.mjs`

---

## 执行摘要（Executive Summary）

尽管 `maolouis/fix-startup-webview` 分支已通过工作目录归一化、全局串行建窗锁（`WINDOW_CREATE_LOCK`）与 `ICoreWebView2::add_ProcessFailed` 看门狗完成了线上止血，但 Hydrogen 二轮实机验收数据表明：**纯待机收起态下应用仍常驻 9 个进程（主进程 13.84 MB + 8 个 `msedgewebview2.exe` 子进程 ≈ 300 MB，整树 Private Bytes 313.39 MB、Working Set 628.62 MB）**，且透明分层 `WS_EX_LAYERED` WebView2 依赖跨进程 DirectComposition 表面，面对显卡驱动重置（TDR）、DWM 重启、长时睡眠唤醒只能做到“崩溃后 700ms~2s 闪烁重建”，无法从架构根源上免疫。同时，`src/App.tsx`（8,420 行）与 `src-tauri/src/lib.rs`（7,801 行）体量庞大，`verify-architecture.mjs` 仍存在 3 个超 900 行历史债务文件（`petVitals.ts` 1,049 行、`PetChat.tsx` 957 行、`AgentConsole.tsx` 956 行）。

本方案提出**「常驻纯原生桌宠壳 + 守护层（Rust） + 复杂交互面板按需挂载与闲置回收（WebView2）」**的渐进式混合架构：

1. **渲染技术路线**：采用 **`Direct2D (ID2D1DCRenderTarget, Premultiplied BGRA) + DirectWrite + UpdateLayeredWindow (32-bit DIBSection)` + 纯 Rust `image` GIF 流式/分帧解码器**。单文件 exe 体积增量 `< 180 KB`，零外部非系统 DLL，天然获得 `alpha == 0` 内核级鼠标穿透、DWM 重启 0ms 无感免疫、GPU 驱动重置 2ms 级自动恢复（含 WARP 软件回退）及跨屏混合 DPI 原子级位置/尺寸/像素同步。
2. **关键架构洞察（进程树归零条件）**：只要进程内存在哪怕 **1 个** 存活的 WebView2 窗口（如当前 `lib.rs:3977` 在 `frontend_ready + 1s` 预热的 `bubble` 窗，或开启的 `bongo-pet` 窗），Chromium 就会常驻拉起 `browser + gpu-process + crashpad + 2×utility + N×renderer` 至少 6 个子进程（底噪 ~190 MB Private Bytes）。因此，**Phase 2 同步将「主桌宠」与「纯展示型 `mode="cloud"` 云朵气泡」原生化，并对面板 WebView2 实施「热态短保活 + 闲置自动 `destroy()`」**——在 **Phase 2 交付即刻**实现待机态 `msedgewebview2.exe` 进程数归零，整树常驻内存从 **~313 MB 直降至 20–30 MB（降幅 > 88%）**，冷启动首帧从 **413ms 提速至 ≤ 65ms**。
3. **分阶段可控落地**：拆分为 **Phase 1 ~ Phase 4** 四个独立可交付、带 Feature Flag 一键回滚的里程碑，Phase 1 先清零 3 个既有超行债务文件并打通 Rust 原子状态存储（`AppStateStore`）与 `DogSlot` 单一几何真值；Phase 2 落地核心原生桌宠与 WebView2 闲置回收；Phase 3 完成 Bongo、陪伴狗、跟随宠与主动聊天守护全原生化；Phase 4 完成 `App.tsx`（降至 ≤ 2,500 行）与 `lib.rs`（降至 ≤ 1,500 行）模块化收官。

---

## 1. 现状耦合盘点（基于真实代码路径与行号）

### 1.1 全量 WebView2 窗口生命周期、内存开销与通信链路盘点

当前仓库共声明 **15 个窗口 label**（`tauri.conf.json` 静态声明 1 个 + `src-tauri/src/window_factory.rs:358-373` 懒创建 14 个），全部共用同一份前端 SPA 入口（`src/main.tsx:17-38` 按 `?window=` 参数分发根组件）：

| 窗口 Label | 定义与创建路径 | 前端根组件 | 窗口样式与几何特征 | 当前生命周期与常驻隐患 | 内存与进程开销（实测/折算） | 核心通信链路 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `main` | `tauri.conf.json:14-27`<br>`lib.rs:7555-7566` | `src/App.tsx`<br>(`IslandApp` / `IslandShell`) | 无边框、`transparent: true`、置顶、`skipTaskbar: true`；收起态约 `151×130` 逻辑 px，展开态放大至 `(slot_w+468)×520` | `Builder::build` 同步创建，**全生命周期永不销毁**（仅崩溃时由 `webview_recovery.rs:538-593` 重建） | 触发 WebView2 基础进程组（~180 MB）+ 主 Renderer（~65–85 MB，含 8420 行 App 与预加载 GIF 缓存） | 60+ `invoke` 命令、20+ Tauri 事件、`localStorage`、`BroadcastChannel` |
| `bubble` | `window_factory.rs:229-231`<br>`lib.rs:3383-3510`<br>`lib.rs:3975-3978` | `src/PetBubble.tsx`<br>(289 行) | 无边框、`transparent: true`、`focusable: false`、置顶；`cloud` `300×动态高`、`hover` `300×500`、`menu` `240×232` | **伪懒创建，实际 100% 常驻**：`frontend_ready` 后 `+1s`（`lib.rs:3977`）无条件预热；首日问候（`App.tsx:6220`）亦立即唤起，关闭只 `hide()` 不销毁 | 独占 1 个常驻 Renderer 进程（~35–45 MB Private Bytes） | `BUBBLE_PAYLOAD` + `pet-bubble-content` 事件；`ResizeObserver` 调 `resize_pet_bubble`；回传 `maltese-pet-action` / `maltese-open-page` |
| `bongo-pet` | `window_factory.rs:273-277`<br>`desktop_extras.rs:249-292` | `src/BongoPet.tsx`<br>(203 行) | 无边框、透明、置顶、不可抢焦点、可选鼠标穿透（`440×358` 默认） | `App.tsx:6268` 启动即调 `sync_desktop_extras`；开启后常驻，关闭只 `hide()`（`desktop_extras.rs:289`） | 独占 1 个常驻 Renderer（~35–45 MB）+ **每 50ms 跨进程 IPC `get_pressed_keys`（20 次/秒）** | `get_pressed_keys` 50ms 轮询、`localStorage` 800ms 轮询、`BroadcastChannel` L2 联动 |
| `companion-1..4` | `window_factory.rs:254-271`<br>`desktop_extras.rs:214-247` | `src/CompanionPet.tsx`<br>(303 行) | 无边框、透明、置顶、不可抢焦点（`200×180` × 最多 4 个） | `petCount > 1` 时创建，关闭只 `hide()` 不销毁（`desktop_extras.rs:242`） | **每只狗独占 1 个 Chromium Renderer（各 ~45–65 MB）**，4 只全开额外消耗 ~220 MB | `usePetGifRotation`、`outerPosition` 2s 轮询、`BroadcastChannel` 接收双狗台词、点击 `emit("maltese-pet-action")` |
| `cursor-pet` | `window_factory.rs:279-283`<br>`desktop_extras.rs:294-355` | `src/CursorPet.tsx`<br>(24 行) | 无边框、透明、置顶、强制鼠标穿透（`120×120`） | `followMouse` 开启时创建，关闭只 `hide()`；Rust 后台线程每 **16ms** `set_position` | 独占 1 个 Renderer（~35–45 MB）仅渲染单个 `<img>` | `localStorage` storage 事件同步轮播配置 |
| `settings` / `retry-1..2` | `window_factory.rs:236-252`<br>`lib.rs:7330-7337` | `src/SettingsWindow.tsx`<br>(812 行) | 标准有边框窗口（`560×780`，居中，`dragDropEnabled: false`） | 托盘或快捷面板触发懒创建；点 `×` 拦截 `CloseRequested` 仅 `hide()`（`window_factory.rs:397`） | 打开后驻留 1 个 Renderer（~50–70 MB，含 GIF 缩略图网格） | 读写 `localStorage` + `emit("maltese-settings-updated")` + 自定义 GIF 管理 IPC |
| `pinned` | `window_factory.rs:315-334`<br>`lib.rs:4251-4295` | `src/PinnedPanel.tsx`<br>(122 行) | 无边框、透明、置顶、`WS_EX_TOOLWINDOW`（`420×560`） | 点击 📌 懒创建，取消固定仅 `hide()`（`lib.rs:4291`） | 打开后驻留 1 个 Renderer（~55–75 MB，内嵌 `PetChat`/`PinnedTodo`/`PinnedMusic`/`AssistantPanel`） | `PINNED_PAGE` + `get_pinned_page` + `maltese-pinned-page` + `localStorage` |
| `translation` | `window_factory.rs:212-227`<br>`translation.rs:56-131` | `src/TranslationWindow.tsx` | 无边框、不透明、置顶、不进任务栏（`480×640`） | `Alt+C` 热键或入口懒创建；关闭拦截仅 `hide()`（`lib.rs:7468-7473`） | 打开后驻留 1 个 Renderer（~40 MB） | `translate_text` / Keyring 凭据 IPC + `translation-window-opened` |
| `plugin` | `window_factory.rs:285-296` | `src/plugins/PluginWindow.tsx` | 标准有边框窗口（`720×640`） | 打开外部插件窗口时懒创建 | 按需 Renderer（~45 MB） | `get_active_plugin` / `run_plugin_action` |
| `billiards` | `window_factory.rs:298-313`<br>`lib.rs:4063-4075` | `src/Billiards.tsx` | 全屏工作区透明置顶无边框窗 | 打开台球游戏时懒创建，退出仅 `hide()`（`lib.rs:4302`）并恢复桌面图标 | 按需 Renderer（~50 MB） | `desktop_icons_begin_game` / `move` / `restore` |

> [!IMPORTANT]
> **Hydrogen 实测进程树拆解（`test-report-startup-webview.md:100, 122-137`）**：
> 测试实例主进程 `maltese-assistant.exe` 自身仅占 **13.84 MB Private Bytes**（GDI 35，USER 79）；其余 **~299.5 MB Private Bytes** 全部来自 8 个 `msedgewebview2.exe` 子进程（`browser ×1`、`gpu-process ×1`、`crashpad-handler ×1`、`utility ×2`、`renderer ×3`\[`main` + 预热 `bubble` + `bongo-pet`\]）。**只要仍有任意 1 个 WebView2 窗口未 `destroy()`，Chromium 共享进程组（~180–210 MB）就不会退出**。因此重构要拿到 80%+ 内存收益，必须让默认待机态下存活的 WebView2 窗口数真正降为 **0**。

---

### 1.2 收起态桌宠能力解耦与归属矩阵（Rust 原生层 vs 按需 WebView2 层）

下表逐项梳理当前收起态桌宠依赖前端的具体逻辑、精确源码位置及目标架构归属：

| # | 能力域 | 现状实现路径与行号 | 现状痛点 / 耦合方式 | 目标归属 | 迁移与解耦策略摘要 |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | **GIF 素材目录解析、角色回退链与轮播队列** | `src/petCharacters.ts:43-283`<br>`src/petGifRotation.ts:171-319`<br>`src/usePetGifRotation.ts:61-139`<br>`src/petRotationBag.ts`<br>`src/tuckGif.ts:11-57`<br>`src/App.tsx:1693-1752` | WebView2 持续解码多帧 GIF 易积压位图缓存；轮播进度与自定义排序存在 `localStorage` | **播放/回退/洗牌袋 → Rust 原生层**<br>**方格墙排序/回收站 UI → 按需 WebView2 层** | Rust `pet_asset_catalog.rs` + `pet_animator.rs` 直接读取 `<resource_dir>/assets/pets` 与 `<data_root>/state/settings.json` 轮播顺序；`PetGifRotationSettings.tsx` 保留在设置页，保存时触发 IPC 热刷新。 |
| 2 | **桌宠自我状态（`petVitals` 4 指标结算与 25 状态权重）** | `src/petVitals.ts:11-594` (1049 行)<br>`src/usePetVitals.ts:88-270`<br>`src/App.tsx:1693-1715, 4873-4885` | 60s 衰减/回血定时器、20s 刷视频采集轮询、15s 聊天时间戳扫描均跑在 `main` WebView2 内 | **状态机/定时结算/权重计算 → Rust 原生守护**<br>**状态条/卡片可视化 → 按需 WebView2 层** | 下沉至 `pet_vitals_engine.rs` 持久化到 `state/pet-vitals.json`；前端 `petVitals.ts` 拆分为 `<900` 行的纯函数与展示辅助模块，面板打开时拉取最新快照。 |
| 3 | **像素级命中框（`petHitBox`）与空白区防误触** | `src/petHitBox.ts:26-112`<br>`src/App.tsx:1753, 2096-2176`<br>`src/App.css:6127-6158` | 每次换 GIF 需创建 `<canvas>` 缩放读取像素算矩形包围盒，只能做矩形近似无法贴合不规则轮廓 | **100% 迁移至 Rust 原生层** | `UpdateLayeredWindow` (`ULW_ALPHA`) 对 `alpha == 0` 像素由 Windows 内核硬件级自动鼠标穿透；`WM_NCHITTEST` 直接 O(1) 读取内存 `DIBSection` 像素实现 `alpha <= 24 -> HTTRANSPARENT` 精确轮廓命中。 |
| 4 | **单击换图+Q弹 / 双击互动 / 右键聊天 / 左键拖拽手势** | `src/App.tsx:1950-2011, 2097-2170`<br>`src/App.css:5180-5197`<br>`src-tauri/src/lib.rs:2342-2440` | JS 捕获指针 → 跨进程调 `start_island_drag` → Rust 起线程每 8ms 轮询 `GetAsyncKeyState` → 完事再 `emit` 回前端写 `localStorage` | **100% 迁移至 Rust 原生窗口 `WndProc`** | `native_pet_input.rs` 原生处理 `WM_LBUTTONDOWN/MOVE/UP`（3px 阈值直接更新 `DogSlot`，消灭 8ms 轮询线程）、320ms 单双击判别、240ms Q 弹缩放曲线，右键/双击按需唤起面板 WebView2。 |
| 5 | **双狗/分身/踢球互动场景动画（`petInteractions`）** | `src/petInteractions.ts:1-149`<br>`src/App.tsx:1731-1747, 2043-2066`<br>`src/App.css:352-415` | 伙伴狗（`84×84`）、分身与小球靠 DOM 节点 + CSS `@keyframes` 合成 | **100% 迁移至 Rust 原生合成器** | `native_pet_compositor.rs` 在同一分层表面按 Z 序合成伙伴层、分身层、主狗层与矢量圆球（三次贝塞尔轨迹插值），伙伴区域 `WM_NCHITTEST` 返回 `HTTRANSPARENT` 不抢点击。 |
| 6 | **闲置趴睡缩边、全屏避让与随机闲逛（`roam`）** | `src/App.tsx:1654-1688, 1776-1804, 5362-5424, 6314-6327`<br>`src/useIslandAutomation.ts:10-112`<br>`lib.rs:933-947, 2484-2490, 3783-3823` | 底层检测 API 均在 Rust，却由前端开 3 个定时器（5s idle / 2.5s fullscreen / 32s roam）往返 IPC 驱动窗口 | **100% 迁移至 Rust 原生守护** | `pet_daemon.rs` 单一低频状态循环内直调 `GetLastInputInfo`、`detect_foreground_fullscreen` 与 `GeometryAuthority`，零 IPC 闭环管理缩边原因栈（`sleep / fullscreen / manual`）。 |
| 7 | **云朵通知气泡（`mode="cloud"`）及 8 类后台触发器** | `src/App.tsx:5609-6252, 8034-8194`<br>`src/PetBubble.tsx:209-221`<br>`lib.rs:3383-3510` | QQ/微信/邮箱、音乐、剪贴板、前台应用等信号均产自 Rust，却要绕道 `main` WebView2 再调 `show_pet_bubble` 唤醒第二个 `bubble` WebView2 | **`cloud` 气泡与触发调度 → Rust 原生层**<br>**`hover` 15 动作复杂面板 → 按需 WebView2（Phase 3 可选原生化）** | `native_cloud_bubble.rs` 用 Direct2D + DirectWrite 原生绘制圆角云朵卡片、小尾巴、自动换行文本、彩色 Emoji 与缩略图；Rust 信号源直通气泡，零 WebView2 开销。 |
| 8 | **主动关怀聊天（`proactiveChat`）** | `src/proactiveChat.ts:1-622`<br>`src/App.tsx:5695-5999` | 30s 轮询在 `App.tsx` 执行，拼接提示词后再 IPC 调回 Rust `local_chat_stream` / `dsh_chat` | **后台定时触发器 → Rust 原生守护（Phase 3）**<br>**设置页预览与纯函数锚点 → 保留 TS** | Phase 2 先支持原生守护轻量触发或复用配置；Phase 3 将完整角度轮换、二元字组去重与流式请求下沉至 `proactive_daemon.rs`，流式首字满 6 字即直推 `native_cloud_bubble`。 |
| 9 | **多实例桌面挂件（`BongoPet` / `CompanionPet` / `CursorPet`）** | `src/BongoPet.tsx` / `CompanionPet.tsx` / `CursorPet.tsx`<br>`src/petLinkBus.ts`<br>`desktop_extras.rs:1-418` | 每开一个挂件多占 1 个 Chromium Renderer（40–65 MB），Bongo 每 50ms 跨进程查按键 | **Phase 3 全部迁移至 Rust 原生分层窗口** | 复用 `LayeredSurface` 渲染框架，Bongo 直接内存缓存静态 PNG 并在原生线程做边沿按键检测；多狗联动由进程内 `mpsc`/广播通道替代 `BroadcastChannel`。 |
| 10 | **展开态复杂业务面板与独立功能窗** | `TodoNotebook` / `MusicPlayerPanel` / `ClipboardHistoryPanel` / `PetChat` / `VideoPage` / `Messages` / `AssistantPanel` / `AgentConsole` / `SettingsWindow` / `PinnedPanel` / `TranslationWindow` / `Billiards` | 富文本、Markdown、表单、歌词滚动、虚拟列表、拖拽网格等重交互 UI | **100% 保留在按需挂载 WebView2 层** | 用户右键/双击入口/热键/托盘触发时按需挂载或唤醒，收起后进入闲置 TTL 倒计时，到期自动 `destroy()` 彻底回收 `msedgewebview2.exe` 进程树。 |

---

## 2. 目标混合架构设计与 Windows 原生渲染技术选型

### 2.1 目标混合架构分层图

```mermaid
flowchart TB
    subgraph Core["Rust 常驻核心进程 (maltese-assistant.exe · 待机 20~30 MB)"]
        direction TB
        Store["AppStateStore (state_store.rs)<br/>原子 JSON 持久化: settings / vitals / todos / chat-draft"]
        Geom["GeometryAuthority (geometry_authority.rs)<br/>唯一真值 DogSlot + 多屏 DPI 指纹 + 任务栏 SafeRect"]
        Router["AppRouter & Hotkey/Tray Hub (app_router.rs)<br/>全局热键 HWND_MESSAGE · 系统托盘 · DSH 本地 API"]

        subgraph Daemon["后台常驻守护层 (pet_daemon.rs · 零 WebView2 依赖)"]
            Vitals["PetVitalsEngine<br/>60s 衰减/回血 · 25 状态权重"]
            Watchers["原生信号源<br/>QQ / 微信 / 邮箱 / 剪贴板 / SMTC 媒体 / 前台活动 / 全屏避让"]
            Proactive["ProactiveDaemon<br/>主动关怀调度 · 待办计时提醒 · 整点/晨昏问候"]
        end

        subgraph NativeUI["Windows 纯原生渲染层 (Direct2D + DirectWrite + UpdateLayeredWindow)"]
            MainPet["NativePetWindow<br/>主桌宠 + 双狗互动图层合成 + 像素 Alpha 命中"]
            CloudBubble["NativeCloudBubble<br/>圆角云朵文字/图片气泡 + 彩色 Emoji"]
            ExtrasPet["NativeExtras (Phase 3)<br/>原生 Bongo 键盘宠 · 陪伴狗 1..4 · 鼠标跟随宠"]
        end

        Lifecycle["WebViewLifecycleManager (window_lifecycle.rs)<br/>按需串行建窗 (WINDOW_CREATE_LOCK) · 热态短保活 · 闲置 TTL 销毁回收"]
    end

    subgraph OnDemandWV2["按需挂载 WebView2 进程树 (msedgewebview2.exe · 闲置到期 0 进程)"]
        PanelWV["panel 窗口 (原 main 展开面板)<br/>待办 / 聊天 / 音乐 / 剪贴板 / 视频 / 消息 / 快捷 / 岛内设置 / Hover 面板"]
        AuxWV["独立按需窗口<br/>settings · pinned · translation · billiards · plugin"]
        SyncBridge["stateSyncBridge.ts<br/>启动首帧 Hydration + localStorage 双向增量同步"]
    end

    Watchers --> Daemon
    Daemon <--> Store
    Daemon --> MainPet
    Daemon --> CloudBubble
    Daemon --> ExtrasPet
    Router --> MainPet
    Router --> Lifecycle
    MainPet <--> Geom
    CloudBubble <--> Geom
    ExtrasPet <--> Geom
    MainPet -- "右键聊天 / 双击面板" --> Lifecycle
    Lifecycle -- "ensure / show / TrySuspend / destroy" --> PanelWV
    Lifecycle -- "ensure / destroy" --> AuxWV
    Store <-->|"IPC 快照与增量写回"| SyncBridge
    SyncBridge --- PanelWV
    SyncBridge --- AuxWV
```

### 2.2 混合运行态与 WebView2 生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> ColdBootNative: 进程启动 (init_early_process_env)
    ColdBootNative --> PureNativeIdle: <60ms 创建原生桌宠窗并恢复 DogSlot<br/>(WebView2 进程数 = 0, 内存 ~24MB)
    ColdBootNative --> WebViewActive: 首次引导未完成 (onboardingDone=false)<br/>按需拉起 panel WebView2

    PureNativeIdle --> PureNativeIdle: 单击换表情/Q弹 · 左键拖拽更新 DogSlot<br/>缩边睡眠 · 全屏避让 · 原生云朵气泡弹出

    PureNativeIdle --> MountingWebView: 用户右键聊天 / 双击打开面板 / 按热键 / 点托盘设置
    MountingWebView --> WebViewActive: window_factory 串行建窗 + Hydration 完成<br/>(原生 16ms 占位反馈 -> ~320ms 面板无缝接管)

    WebViewActive --> WarmKeepAlive: 用户按 Esc / 失焦收起 / 关闭辅助窗口<br/>(window.hide + TrySuspend, 启动闲置 TTL 倒计时)

    WarmKeepAlive --> WebViewActive: TTL 内再次打开面板<br/>(<25ms 瞬时唤醒显示, 取消倒计时)

    WarmKeepAlive --> ReclaimingWebView: 闲置满 TTL (默认 3min) 且无活跃流式聊天/无置顶 pinned 窗
    ReclaimingWebView --> PureNativeIdle: Flush 草稿至 AppStateStore -> window.destroy()<br/>(ExitRequested 拦截保活, msedgewebview2 整树退出)
```

---

### 2.3 Windows 原生渲染技术选型四维对比与推荐结论

针对收起态桌宠、双狗互动层与云朵气泡的渲染需求，对三种候选技术栈在四大核心工程维度上进行严格对比：

| 评估维度 | 方案 A：`Direct2D + DirectComposition`<br>(`IDCompositionDevice` + DXGI Composition SwapChain) | 方案 B（最终推荐）：`Direct2D + DirectWrite + UpdateLayeredWindow`<br>(`ID2D1DCRenderTarget` + 32-bit `PBGRA` `DIBSection`) | 方案 C：`CPU 光栅化 + UpdateLayeredWindow`<br>(`tiny-skia` / `softbuffer` / `skia-safe`) |
| :--- | :--- | :--- | :--- |
| **1. 逐像素 Alpha 抗锯齿与 GIF 缩放/镜像性能** | **高画质但有穿透缺陷**：GPU 硬件插值缩放与仿射变换极快；**但 DirectComposition 表面不走传统 GDI 分层 Alpha 命中表**，透明像素默认拦截鼠标（与 WebView2 同一通病），仍需额外维护 CPU Alpha 掩码或轮询穿透，且窗口改尺寸时易现 DXGI 左上角拉伸重影。 | **画质与穿透双优**：`ID2D1DCRenderTarget`（`D2D1_ALPHA_MODE_PREMULTIPLIED`）提供硬件/WARP 高质量双线性与立方插值缩放、Q 弹仿射变形及 DirectWrite 彩色 Emoji 渲染；`ULW_ALPHA` 提交后 **`alpha == 0` 像素由内核 `win32k` 100% 自动鼠标穿透**，`WM_NCHITTEST` 直接查 `DIBSection` 内存指针即可实现 `alpha <= 24` 半透明毛边防误触。小窗口（~`200×180`）单帧提交仅拷贝 ~140 KB，10 FPS 动画期 CPU `< 0.15%`。 | `skia-safe` 编译慢且单 exe 暴涨 +15~25 MB，直接排除；`softbuffer` 不支持 `ULW_ALPHA` 逐像素透明；`tiny-skia` 纯 CPU SIMD 缩放清晰，但**无内置文本排版与系统彩色 Emoji 渲染能力**，若画云朵气泡需额外引入 `cosmic-text` + `swash`（+2~3 MB 体积且彩色字体兼容性弱）。 |
| **2. DWM 重启 / 锁屏唤醒 / GPU 驱动重置恢复复杂度** | **高复杂度**：显卡驱动重置（TDR）时 `ID3D11Device` → `IDXGISwapChain1` → `IDCompositionDevice/Target/Visual` 整条五层 COM 链同时失效，重建时序稍有偏差即复现永久透明死窗。 | **极简且天然免疫 DWM 重启**：`UpdateLayeredWindow` 位图由内核窗口管理器持有副本，**DWM 重启、锁屏解锁即使 0 次重绘也绝不黑屏或丢失画面**；遇 GPU 驱动重置（`EndDraw` 返回 `D2DERR_RECREATE_TARGET`），仅需丢弃并重建单个 `ID2D1DCRenderTarget`（内存中的已解码 GIF 帧完全不受影响；极端无显卡环境自动切 `D2D1_RENDER_TARGET_TYPE_SOFTWARE` WARP），`< 2ms` 无感自愈。 | 纯 CPU 内存绘制，无 GPU 设备丢失分支，同样天然免疫 DWM 重启；但软件绘制大尺寸圆角阴影与多图层混合时 CPU 峰值高于方案 B。 |
| **3. 多屏 + 混合 DPI（100% + 150%）清晰度与 `DogSlot` 集成** | 跨 DPI 拖动需分步执行 `SetWindowPos` 与 `ResizeBuffers`，两步异步间易出现 1–2 帧错位或缩放闪烁。 | **单系统调用原子同步**：`UpdateLayeredWindow` 在**同一个原子调用中同时提交物理坐标 `pptDst`、新物理尺寸 `psize` 与按新 DPI 重新从 `240×240` 源帧采样的高清 `hdcSrc`**，跨 100% ↔ 150% 副屏零模糊、零跳变帧，与 `DogSlot` 物理矩形 1:1 咬合。 | 与方案 B 共享 `UpdateLayeredWindow` 原子提交优势，混合 DPI 几何表现一致。 |
| **4. 单文件 exe 体积增量与零外部 DLL 约束** | 需链接 `d3d11.dll`、`dxgi.dll`、`dcomp.dll`、`d2d1.dll` 系统导入表，COM 胶水代码较重（约 +250 KB）。 | **极致轻量（`< 180 KB` 增量）**：复用 `Cargo.toml` 现有 `windows = "0.61"`（新增 `Win32_Graphics_Direct2D`、`Win32_Graphics_DirectWrite` 等静态导入特性）与 `image = "0.25"`（开启 `"gif"` 纯 Rust 解码特性）。仅静态导入系统内置 `d2d1.dll` / `dwrite.dll`（System32 标配），**零 `LoadLibraryW` 调用、零伴生 DLL**，100% 通过 `verify-single-exe.mjs` 与 `verify-packaging.mjs`。 | `tiny-skia` 纯图形约 +200 KB；若补齐中文字体回退与 Emoji 光栅化库则膨胀至 +2.5 MB 以上。 |

**最终选型结论**：选用 **方案 B（`Direct2D ID2D1DCRenderTarget + DirectWrite + UpdateLayeredWindow` + `image` crate GIF 解码）** 作为 Maltese 原生桌面渲染底座。

---

### 2.4 GIF 解码、三级受控帧缓存与零句柄泄漏设计

基于对当前仓库 `assets/pets` 的实测盘点：全库共 **789 张 GIF**（磁盘总计 **65.15 MB**，平均单文件 **84.6 KB**，最大文件 `办公椅.gif` **869.0 KB**；其中 **750 张［95.1%］为标准 `240×240` 分辨率**，另有少量 `300×300` / `360×360` / `640×640`，且用户可上传 `≤ 8 MB` 自定义 GIF）。为确保常驻总内存稳定在 **20–30 MB**、GDI 句柄零泄漏、待机 CPU ≈ 0%，设计如下：

1. **只建路径索引，绝不全量预加载**：
   - 启动时 `pet_asset_catalog.rs` 仅构建轻量内存清单索引（789 条相对路径与角色动作映射，堆内存占用 **`< 80 KB`**），磁盘 GIF 按需读取。
2. **三级受控内存缓存池（总内存硬上限 ≤ 8 MB）**：
   - **L1 当前活跃动画槽（`ActiveClip`，容量 = 主狗 1 槽 + 临时互动伙伴 1 槽）**：
     - 使用 `image::codecs::gif::GifDecoder` 严格处理 GIF89a 独立局部调色板与 `DisposalMethod`（`Keep` / `Background` / `Previous`，100% 兼容 `scripts/repair-white-bg-transparency.py` 手写的 255 号透明索引与 `disposal=2` 容器），输出预乘 Alpha `PBGRA8` 帧序列。
     - **自适应双模解码（防自定义大图爆内存）**：
       - **常规展开模式**（当 `width × height × frames × 4 <= 6 MB`，覆盖 100% 内置 `240×240` 素材，15 帧约 `240×240×4×15 = 3.3 MB`）：一次性解码为连续内存帧数组，播放期 **0 分配、0 解码 CPU 开销**，仅按帧延时做 Direct2D 位图贴图。
       - **流式环形模式（`StreamingGifPlayer`）**（当用户自定义 GIF 展开超 `6 MB`，如 `640×640 × 100 帧 = 156 MB`）：仅在内存中保留压缩源字节（`≤ 8 MB`）与单张合成画布缓冲（`width × height × 4 ≤ 1.6 MB`），按帧定时器增量步进解码下一帧，彻底封死大图 OOM 风险。
   - **L2 下一张预热槽（`NextClipSlot`，容量 = 1）**：
     - 在轮播切换前 `500ms` 由后台低优任务提前解码下一张 GIF；到点时原子交换 `Arc<Clip>` 指针并立即 `drop` 旧帧缓冲，兼顾切换零卡顿与单份内存占用。
   - **L3 压缩字节微缓存（`RawBytesLru`，容量 = 8 张，上限 `1 MB`）**：
     - 缓存最近高频触发动作（如 `pet` 摸头、`happy`、`sleeping`）的原始 `.gif` 压缩字节（8 张约 680 KB），连续互动零磁盘 I/O。
3. **RAII 固定 GDI 表面（零 GDI 句柄泄漏铁律）**：
   - 每个原生分层窗口实例（如 `NativePetWindow`）封装唯一的 `LayeredSurface { mem_dc: CreatedDc, dib: DibBitmap, bits_ptr: *mut u8, size: PhysicalSize }`：
     - **严禁在帧渲染循环中创建或销毁任何 `HDC` / `HBITMAP` / `HRGN`**！
     - 整个窗口生命周期仅持有 **1 个 `HDC` + 1 个 `HBITMAP`**（主狗 + 云朵气泡合计仅新增 **4 个 GDI 句柄**），仅当窗口物理像素尺寸改变（调缩放比例或跨不同 DPI 屏幕）时才按 RAII 顺序先 `SelectObject` 还原旧句柄、`DeleteObject`、`DeleteDC` 后重建。
4. **按帧 Deadline 休眠调度（CPU 待机 ≈ 0.00%）**：
   - 渲染线程不跑固定 `60 FPS / 16ms` 空转循环，而是基于当前帧真实 `delay_ms`（通常 `80–120ms`，即 8–12 FPS）使用 `MsgWaitForMultipleObjectsEx` / `WaitableTimer` 精确挂起：
     - 单帧静态图、窗口隐藏（全屏避让 `hide` / 托盘隐藏）或系统锁屏/休眠（联动 `display_surface_watch::is_system_suspended_or_locked()`）期间，**帧定时器完全停表，唤醒次数 = 0，CPU 占用 = 0.00%**。

---

## 3. WebView2 按需挂载、预热与闲置回收机制

### 3.1 交互展开低延迟策略对比与推荐权衡

当用户右键小狗打开聊天、双击打开互动面板或按下全局快捷键时，需在**待机低内存**与**交互响应速度**之间取得最佳平衡：

| 维度 | 策略一：每次收起立即销毁（0s 保活，纯冷建） | 策略二：收起仅 `hide()` 永不销毁（现状） | 策略三（推荐）：热态短保活 + 闲置 TTL 自动销毁回收 |
| :--- | :--- | :--- | :--- |
| **开机冷启动内存** | **~22–28 MB**（0 个 WebView2） | ~313 MB（9 个进程） | **~22–28 MB**（已完成首次引导时启动 0 个 WebView2） |
| **首次展开面板延迟** | p50 ~320–420 ms | < 16 ms（启动已预付代价） | **原生过渡反馈 ≤ 16 ms** + 面板首帧接管 **p50 ~320–380 ms** |
| **短时间内反复开关延迟** | 每次均需 ~350 ms（体验割裂） | < 16 ms | **p50 ≤ 25 ms**（保活窗口期内瞬时 `show()`） |
| **长时挂机常驻内存** | **~22–28 MB** | ~313 MB（且有 GPU/Renderer 崩溃风险） | **闲置满 TTL（默认 3 分钟）后自动回落至 ~22–28 MB（0 个 WebView2）** |

**低延迟体验保障细节**：
1. **16ms 原生即时响应层**：用户在冷态（WebView2 尚未挂载）右键小狗打开聊天时，原生窗口在 **1 帧（< 16ms）内**立即执行小狗回应轻跳，并在目标展开侧（复用 `GeometryAuthority` 算出的 `panel_side` / `panel_vertical`）绘制圆角毛玻璃加载骨架卡；后台线程同步通过 `window_factory` 创建 `panel` WebView2，挂载完成收到 `panel_ready` 握手后同一帧隐藏骨架卡并 `show + set_focus` 面板、自动聚焦聊天输入框（保留 `PetChat.tsx:111-117` 自动 `focus()`）。
2. **热态保活期挂起降耗**：面板收起进入保活期（默认 `180s`）时，先执行 `window.hide()`，再通过 `webview2-com` 调用 `ICoreWebView2_3::TrySuspend()` 让 Chromium 主动压缩后台工作集；保活期内再次唤起先调 `Resume()` + `show()`，耗时 `< 25ms`。
3. **到期干净回收**：保活倒计时归零且满足安全条件（无可见 WebView2 窗、无流式生成中任务、无置顶 `pinned` 窗或仅针对已隐藏窗口分别回收）时，调用 `window.destroy()`。当最后一个 `WebviewWindow` 销毁后，`msedgewebview2.exe` 全部子进程在 200–500ms 内由系统自动退出。

---

### 3.2 WebView2 销毁期间的状态持久化与后台守护 100% 连续性

为确保**销毁全部 WebView2 后，消息提醒、主动关怀、全局热键、全屏避让、待办提醒、未发聊天草稿 100% 正常工作且零数据丢失**，建立如下双层状态与守护架构：

#### （1）`AppStateStore`（`<data_root>/state/*.json`）替代 `localStorage` 单点依赖
当前所有业务配置只存于 `EBWebView\Default\Local Storage\leveldb`，Rust 端无法直接读取。重构引入 `src-tauri/src/state_store.rs`（全部采用 `.tmp` + `rename` 原子落盘，跟随便携目录 `paths::data_root()`）：

| 状态文件 | 承载内容（与原 `localStorage` 键一一映射） | 读写职责 |
| :--- | :--- | :--- |
| `state/settings.json` | `IslandSettings`（缩放、透明度、锁角、全屏避让三档开关、气泡开关与配色、睡眠秒数、闲逛、音效、主动程度等）、`character`（小白/小鸡毛/双狗）、轮播配置与范围、热键绑定、多屏偏好（`islandScreen`/`bongoScreen`） | Rust 启动直读驱动原生桌宠与守护；设置面板修改时通过 `update_app_settings` 原子落盘并广播热更新 |
| `state/pet-vitals.json` | 体力/情绪/亲密/专注 4 指标、睡眠档位、离线回血记录、当日上限计数、最近 30 条互动事实日志、洗牌袋进度 | `pet_vitals_engine.rs` 独占写盘；前端状态条/卡片只读快照 |
| `state/todos-active.json` | 今日待办列表（`focusd-island-todos`）、进行中 `activeTodoId`、计时起点、跨日归档摘要 | 前端 `TodoNotebook` 增删改同步写回；Rust `pet_daemon` 读取以执行计时气泡提醒与专注度累加 |
| `state/chat-store.json` | 最近 60 条聊天消息（`focusd-island-pet-chat-messages`）、`sessionId`、**未发送输入框草稿 `draft` + 待发附件缓存路径**、主动聊天历史与冷却记录、`localChatConfig` | 输入框 300ms 防抖自动保存草稿（收起时强制 flush），WebView2 销毁重建后草稿一字不丢；主动聊天与流式回复由 Rust 直接追加写入 |

- **老用户无感迁移与前端零侵入兼容（`src/stateSyncBridge.ts`）**：
  - **首次升级迁移**：若启动检测 `<data_root>/state/settings.json` 不存在而旧 `EBWebView` 存在，后台静默拉起一次隐藏迁移页导出全部既有 `localStorage` 键值写入 `state/*.json`，落盘 `migrated_at` 标记后立即 `destroy()` 释放 WebView2。
  - **Hydration 镜像桥**：每次按需拉起 WebView2 时，`src/main.tsx` 在挂载 React 前同步注入 `get_hydration_snapshot` 到内存与 `window.localStorage`，并拦截 `Storage.prototype.setItem/removeItem` 将关键键异步镜像回 `AppStateStore`。借此**现有前端业务组件无需重写存储读写逻辑，`verify-parity.mjs` 的存储键锚点 100% 保持原样**。

#### （2）8 类后台任务在「0 WebView2」状态下的工作闭环
1. **QQ / 微信 / QQ 邮箱通知**：`qq_notifications.rs`、`wechat_reminders.rs`、`qq_mail.rs` 本身即为 Rust 常驻后台线程。改造其 `publish()` 函数：除向在线 WebView2 `emit` 外，直接调用 `pet_daemon::notify_message()`，在收起态立即切换原生小狗为 `attention` 动作、触发 `duo-wave` 互动并弹出 `NativeCloudBubble`。
2. **音乐会话监听与切歌气泡**：`media_control.rs` 常驻单 MTA 线程（已由 `fix-startup-webview` 修复）增加曲目边沿检测，结合 `activity::get_active_activity()` 排除浏览器看视频场景后，直接驱动原生桌宠 `listening` 状态与切歌陪伴云朵气泡。
3. **剪贴板历史与复制摘要气泡**：`clipboard_history.rs` 捕获新文本/图片时直通 `pet_daemon::notify_clipboard()`，按 `settings.clipboardBubble` 弹出带缩略图的原生云朵气泡。
4. **待办计时提醒与跨日检测**：`pet_daemon` 读取 `todos-active.json`，当 `activeTodoId` 非空时按 `todoReminderMinutes` 定时弹出原生进度提醒气泡 + `comfort` 互动，每 5 分钟累加 `focus` 指标。
5. **主动关怀聊天（`ProactiveDaemon`）**：Rust 端按 30s 节拍评估静音时段、每小时上限、前台活动持续时长（`streak`）与角度去重，直接调用 `local_chat` / `dsh_chat` 内部 Rust 函数发起流式生成；流式满 6 个汉字立即弹出 `NativeCloudBubble` 并逐字刷新，完成后追加进 `state/chat-store.json`。
6. **全屏避让 / 闲置睡眠缩边 / 随机闲逛**：`pet_daemon` 每 2.5s 聚合执行一次 `detect_foreground_fullscreen` 与 `GetLastInputInfo` 判定，按三档独立开关控制原生主狗缩边/隐藏以及 Bongo/陪伴狗显隐。
7. **整点报时 / 晨昏问候 / 久坐提醒**：在同一低频守护循环中触发原生音效播放与云朵问候气泡。
8. **全局热键与托盘控制**：`wake_shortcut`（默认 `Ctrl+Alt+Shift+M`）直接切换原生桌宠窗口显隐（耗时 `< 2ms`）；`collapse_shortcut`（`Ctrl+Alt+Shift+C`）收起当前展开面板并启动回收计时；`shortcut_hotkeys` 与 `translation`（`Alt+C`）通过 `window_lifecycle::open_or_wake()` 按需拉起对应 WebView2。

---

### 3.3 与 `window_factory.rs` 串行建窗锁及 `webview_recovery.rs` 的兼容演进

1. **`RunEvent::ExitRequested` 常驻守护拦截（防误退红线）**：
   - Tauri 默认在最后一个 `WebviewWindow` 关闭销毁时发出 `RunEvent::ExitRequested { code: None }` 退出进程。
   - 在 `src-tauri/src/lib.rs:7776` 将现有的 `is_recreating_main_window()` 守卫升级为全局 `APP_QUIT_REQUESTED: AtomicBool`（仅当用户点击托盘「退出 Maltese」显式置 `true`）：凡 `code.is_none() && !APP_QUIT_REQUESTED.load(SeqCst)` 一律调用 `api.prevent_exit()`，保证闲置回收销毁全部 WebView2 后原生桌宠与后台守护稳健常驻。
2. **复用并扩展 `window_factory.rs` 全局串行锁（生命周期读写互斥）**：
   - 完整保留 `486f502` 验证通过的 `mark_main_thread()`、`WINDOW_CREATE_LOCK` 与 `wait_window_materialized()` HWND 物化屏障，继续根治 `tauri-runtime-wry` 的 `web_context.lock()` 同线程重入死锁。
   - **关键扩展**：`window_lifecycle.rs` 执行闲置 `destroy()` 时**必须获取同一把 `WINDOW_CREATE_LOCK` 并调用 `wait_window_removed()`**！这彻底消除了“后台刚发起 `panel.destroy()` 尚未注销完毕，用户同一毫秒右键点击触发 `ensure("panel")` 撞上残留死壳”的竞态窗口。
3. **`webview_recovery.rs` 与 `display_surface_watch.rs` 职责收敛**：
   - `webview_recovery` 仅对**当前已创建且可见**的按需 WebView2 窗口执行 5s 心跳巡检与崩溃自愈；若处于隐藏保活期（`WarmKeepAlive`）的 WebView2 发生 `ProcessFailed`，**不再拉起恢复，而是直接 `destroy()` 顺势回收**。
   - `display_surface_watch.rs` 捕获锁屏解锁、休眠唤醒、`WM_DISPLAYCHANGE`、`TaskbarCreated` 时，直接通知 `GeometryAuthority` 校验多屏回退与原生窗口位置，无需对原生窗口做表面重建折腾。

---

## 4. 分阶段渐进实施路线图（可独立交付、可灰度开关回滚）

> [!TIP]
> **核心收益兑现节点声明**：**Phase 2 完成交付时（无需等待 Phase 3/4）**，默认单宠配置下即可完整兑现**「待机 WebView2 进程归零、整树常驻内存从 ~313 MB 直降 88%+ 至 20–30 MB、冷启动提速至 ≤ 65ms、收起态桌宠与通知气泡对 DWM/GPU 崩溃 100% 根源免疫」**的核心架构收益！

### 阶段总览与模块归属排期

- **既有 3 个超 900 行债务文件处理节点**：全部放在 **Phase 1** 一次性拆解清零，使 `node scripts/verify-architecture.mjs` 立即恢复 **退出码 0**，成为后续所有阶段的自动化硬门禁。
- **云朵气泡（`mode="cloud"`）处理节点**：放在 **Phase 2** 与主桌宠同步原生化（消除启动 `+1s` 预热 `bubble` WebView2 与日常通知拉起 Chromium 进程树的底噪）。
- **Bongo 模式、陪伴狗（`companion-1..4`）、鼠标跟随宠（`cursor-pet`）与主动聊天守护处理节点**：放在 **Phase 3** 集中原生化（直接复用 Phase 2 验证成熟的 `LayeredSurface` 与 `PetAnimator`）。
- **`App.tsx` 与 `lib.rs` 大规模瘦身收官**：放在 **Phase 4** 在灰度稳定后安全移除旧收起态桥接冗余并下调行数预算阈值。

---

### Phase 1：状态存储与 `DogSlot` 几何底座收敛 + 超行架构债清零

- **目标范围**：不改变现有窗口渲染形态（零用户感知风险），先行打通脱离 WebView2 所需的 Rust 原子状态中心（`AppStateStore`）、收敛 `GeometryAuthority` 单一真值 `DogSlot`，并清零 `verify-architecture.mjs` 全部 3 个既有超 900 行违规文件。
- **涉及新增 / 修改模块清单（严格满足单模块 ≤ 900 行，`App.tsx` 只缩不增）**：
  - **前端拆分消债（3 个超标文件全部压降至 ≤ 750 行）**：
    - 拆分 `src/petVitals.ts`（1,049 行 → ≤ 580 行）：抽出权重与表情包选择至新增 `src/petVitalsWeights.ts`（~260 行）、互动事实日志与摘要至新增 `src/petVitalsLog.ts`（~220 行），原 `src/petVitals.ts` barrel re-export 保持所有外部 import 兼容；
    - 拆分 `src/PetChat.tsx`（957 行 → ≤ 660 行）：抽出流式请求、模型预热与排队状态机至新增 `src/usePetChatStream.ts`（~320 行）；
    - 拆分 `src/AgentConsole.tsx`（956 行 → ≤ 650 行）：抽出类型定义与格式化纯函数至新增 `src/agentConsoleTypes.ts`（~190 行）及流水线子面板 `src/AgentPipelinePanel.tsx`（~160 行）；
    - 新增 `src/stateSyncBridge.ts`（~240 行）：Hydration 注入与 `localStorage` 双向同步桥；从 `src/App.tsx`（8,420 行 → ≤ 8,250 行）抽离设置/待办存储落盘样板代码。
  - **Rust 新增 / 修改模块**：
    - 新增 `src-tauri/src/state_store.rs`（≤ 520 行）：`<data_root>/state/*.json` 原子读写、版本迁移与 Hydration 命令；
    - 升级 `src-tauri/src/geometry_authority.rs`（84 行 → ≤ 480 行）：落地 `DogSlot` 单一真值状态机，收拢 `lib.rs` 中分散的位置缓存锁，`src-tauri/src/lib.rs` 从 7,801 行缩减至 ≤ 7,550 行。
- **Feature Flag 回滚开关**：`MALTESE_STATE_STORE=0`（或配置文件 `"stateStoreEnabled": false`）可退回纯 `localStorage` 模式；`MALTESE_GEOM_AUTHORITY=0` 回退旧几何路径。
- **依赖前置条件**：当前 `678fba5` 基线。
- **Hydrogen 量化验收门禁**：
  1. `node scripts/verify-architecture.mjs` **退出码 = 0**（0 超标文件，`App.tsx` < 8,420 行）；
  2. `pnpm build`、`verify-parity.mjs`（17/17）、`verify-single-exe.mjs` 全部 PASS；
  3. Rust 单测新增 `state_store` 原子读写/损坏恢复与 `geometry_authority` 状态机用例，全量 PASS；
  4. 主/副屏 × 双击/右键/Esc/拖拽/重启各 5 次实机回归 `dx = dy = 0`，老用户 `localStorage` 数据 100% 自动同步至 `<data_root>/state/`。

---

### Phase 2（核心收益里程碑 🎯）：主桌宠与云朵气泡纯原生化 + 面板 WebView2 按需挂载与闲置回收

- **目标范围**：用 Win32 + Direct2D + `UpdateLayeredWindow` 原生分层窗口接管收起态主桌宠、双狗互动图层合成与 `mode="cloud"` 云朵消息气泡；将 `petVitals` 结算、睡眠缩边、全屏避让、闲逛、消息/音乐/剪贴板/待办提醒触发器迁入 `pet_daemon`；废除启动预热 `bubble` WebView2，将原 `main` WebView2 改造为按需挂载、闲置 N 分钟自动 `destroy()` 的 `panel` 窗口。**本阶段落地即实现单宠待机 0 WebView2 进程、内存直降 > 88%、DWM/GPU 崩溃免疫。**
- **涉及新增 / 修改模块清单（单模块严格 ≤ 700 行）**：
  - **Rust 新增模块**：
    - `src-tauri/src/native_surface.rs`（≤ 420 行）：RAII `DIBSection` + `ID2D1DCRenderTarget` + `DirectWrite` + `UpdateLayeredWindow` 通用分层画布与 `D2DERR_RECREATE_TARGET` 2ms 自愈；
    - `src-tauri/src/pet_asset_catalog.rs`（≤ 360 行）：外置 `resources/assets/pets` 与自定义 `pet-gifs` 路径解析、角色动作回退链、洗牌袋抽样；
    - `src-tauri/src/pet_animator.rs`（≤ 520 行）：GIF89a 分帧解码器、自适应流式/展开双模缓存（`≤ 8 MB`）、Q 弹/翻转变换曲线与精确帧延时调度器；
    - `src-tauri/src/native_pet_window.rs`（≤ 620 行）：主桌宠原生 HWND、`WM_NCHITTEST` 像素级 Alpha 穿透、单双击/右键/拖拽手势、双狗互动场景图层合成；
    - `src-tauri/src/native_cloud_bubble.rs`（≤ 460 行）：原生圆角云朵卡片、左右/上下自动翻边避任务栏、彩色 Emoji 文本排版、缩略图渲染与 TTL 淡出；
    - `src-tauri/src/pet_vitals_engine.rs`（≤ 480 行）：4 指标衰减/离线回血/事件记账与 25 状态轮播权重引擎；
    - `src-tauri/src/pet_daemon.rs`（≤ 580 行）：常驻后台协调器（接管全屏避让、idle 睡眠缩边、roam、待办提醒、音乐/剪贴板/QQ/微信/邮箱气泡直连）；
    - `src-tauri/src/window_lifecycle.rs`（≤ 450 行）：按需串行建窗、热态 `TrySuspend` 保活、闲置 TTL 自动 `destroy()` 回收与 `ExitRequested` 常驻保护；
    - `src-tauri/src/app_router.rs`（≤ 320 行）：全局热键、托盘菜单与 DSH API 在原生层与按需 WebView2 间的统一分发。
  - **前端修改模块**：
    - `src/App.tsx`（继续缩减至 ≤ 7,600 行）：当 `native_pet_renderer` 启用时，挂载为纯展开面板容器（跳过前端重复的后台轮询与收起态 DOM 测量）；
    - `src/PetChat.tsx`：接入草稿 300ms 防抖同步至 `state/chat-store.json`。
- **Feature Flag 回滚开关**：
  - `native_pet_renderer`（当前默认 `false`：2.1.0 只交付底座，默认走传统常驻 `main + bubble` WebView2 路径；可用环境变量 `MALTESE_NATIVE_PET=1` 或 `state/settings.json` 中 `"nativePetRenderer": true` 启用实验，`MALTESE_NATIVE_PET=0` 可强制回传统路径；托盘诊断菜单亦提供紧急切换入口）。
- **依赖前置条件**：Phase 1 完成并通过门禁。
- **Hydrogen 量化验收门禁**：
  1. **模拟 `System32` 开机自启 20 轮**：20/20 PASS，原生桌宠首帧可见 **p50 ≤ 65ms / p95 ≤ 120ms**；
  2. **待机内存与进程树门禁**：单宠默认配置冷启动稳定 30s 后，**`msedgewebview2.exe` 子进程数 = 0**，整树 Private Bytes **≤ 30 MB**（Working Set **≤ 55 MB**）；
  3. **面板按需挂载与闲置回收门禁**：右键打开聊天面板 → 发送消息/留存未发草稿 → Esc 收起 → 保活期内再开耗时 **≤ 30ms** → 静置满 TTL（测试环境可配 `MALTESE_WEBVIEW_IDLE_TTL_SECS=15` 加速验证）后，`msedgewebview2.exe` 进程数自动归 **0**，Private Bytes 回落 **≤ 32 MB**；再次打开聊天，历史消息与未发草稿 **100% 完整恢复**；
  4. **无 WebView2 守护连续性门禁**：在 `msedgewebview2.exe = 0` 状态下，逐项实测微信/QQ/剪贴板通知云朵气泡、待办到点提醒、全屏视频自动缩边与退出恢复、`Ctrl+Alt+Shift+M` 显隐热键全部 100% 生效；
  5. **DWM / GPU 混沌注入门禁**：重启 `dwm.exe`、模拟 `D2DERR_RECREATE_TARGET`、在面板展开时强杀 `msedgewebview2.exe` GPU/Renderer 进程——原生主宠全程无闪烁、无黑屏、无僵死；2 小时连续轮播 GDI 句柄净增 **= 0**。

---

### Phase 3：Bongo 模式、陪伴狗、鼠标跟随宠原生化 + 主动聊天守护完全独立

- **目标范围**：将剩余三类桌面透明常驻挂件（`bongo-pet`、`companion-1..4`、`cursor-pet`）及 `proactiveChat` 主动关怀 LLM 调度器全部迁入 Rust 原生层，彻底消除开启多狗或 Bongo 时的 WebView2 进程回潮与 50ms 高频 IPC 轮询。
- **涉及新增 / 修改模块清单（单模块 ≤ 600 行）**：
  - `src-tauri/src/native_bongo_window.rs`（≤ 420 行）：内存常驻 `/assets/bongo/*.png` 静态帧（< 2 MB），原生线程低开销检测按键边沿并驱动 `LayeredSurface` 镜像/透明度绘制，零 IPC 轮询；
  - `src-tauri/src/native_companions.rs`（≤ 520 行）：复用 `NativePetSurface` 承载最多 4 只陪伴狗与 1 只 `cursor-pet`，通过进程内 `pet_link_channel` 执行双狗联动位移、缩放脉冲与台词小气泡；
  - `src-tauri/src/proactive_daemon.rs`（≤ 560 行）：完整移植 `proactivePlan`、情境稳定度、9 角度轮换、二元字组相似度去重，进程内直调 `local_chat` / `dsh_chat` 流式输出至 `NativeCloudBubble`；
  - 可选升级（视老板决策 2）：新增 `src-tauri/src/native_hover_card.rs`（≤ 480 行）将双击 15 项互动动作卡原生化，使日常双击摸头/喂食/睡觉同样零 WebView2 启动。
- **Feature Flag 回滚开关**：
  - `native_extras_renderer`（`MALTESE_NATIVE_EXTRAS=0|1`，回滚时 `desktop_extras.rs` 继续走懒创建 WebView2）；
  - `native_proactive_daemon`（`MALTESE_NATIVE_PROACTIVE=0|1`）。
- **依赖前置条件**：Phase 2 完成并通过门禁。
- **Hydrogen 量化验收门禁**：
  1. 开启「主狗 + Bongo + 4 只陪伴狗 + 鼠标跟随 + 主动聊天」满配状态待机：**`msedgewebview2.exe` 进程数 = 0**，整树 Private Bytes **≤ 42 MB**（较旧架构满配 ~520 MB+ 下降 **> 91%**）；
  2. Bongo 按键敲击响应延迟 **≤ 16ms**，空闲时无按键轮询 IPC；主动聊天触发后流式首字上屏气泡且自动写入 `chat-store.json`。

---

### Phase 4：`App.tsx` / `lib.rs` 模块化拆解收官与防反弹预算锁死

- **目标范围**：在 Phase 2/3 原生链路全面稳定后，按 `docs/architecture.md` §4 路线完成 `src/App.tsx` 与 `src-tauri/src/lib.rs` 的大模块拆解，清理旧常驻收起态冗余桥接，并对用户主动长期打开的 `pinned` 置顶窗施加 WebView2 低内存策略。
- **涉及新增 / 修改模块清单**：
  - **前端拆分（`src/App.tsx` 从 ~7,600 行降至 ≤ 2,500 行）**：
    - 拆出 `src/todoStore.ts`（≤ 450 行）+ `src/TodoNotebook.tsx`（≤ 750 行）+ `src/ArchiveBrowser.tsx`（≤ 520 行）；
    - 拆出 `src/musicLyrics.ts`（≤ 320 行）+ `src/MusicPlayerPanel.tsx`（≤ 680 行）；
    - 拆出 `src/settingsTypes.ts`（≤ 380 行）+ `src/LayoutEditor.tsx`（≤ 780 行）；
    - 消除 `PinnedPanel.tsx` 在 `verify-architecture.mjs` 中的 `KNOWN_APP_DEPENDENCIES` 历史豁免，并将 `APP_BUDGET` 从 `9161` 下调锁死至 **`2600`**。
  - **Rust 拆分（`src-tauri/src/lib.rs` 从 ~7,500 行降至 ≤ 1,500 行）**：
    - 拆出 `src-tauri/src/tray_menu.rs`（≤ 280 行）、`src-tauri/src/taskbar_safe.rs`（≤ 360 行）、`src-tauri/src/shortcut_discovery.rs`（≤ 580 行）、`src-tauri/src/agent_hooks.rs`（≤ 460 行）；`lib.rs` 仅保留核心生命周期装配与 `generate_handler!`。
  - **`pinned` 常驻置顶窗优化**：当用户固定标签到桌面时，对该 `ICoreWebView2_19` 设置 `MemoryUsageTargetLevel = COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW`，并在锁屏期间自动 `TrySuspend()`。
- **Feature Flag 回滚开关**：保留 `native_pet_renderer` 配置项一整个大版本周期，确认零回归后再移除旧回退壳。
- **依赖前置条件**：Phase 3 完成并通过门禁；若移除旧前端轮播挂点需同步更新 `scripts/verify-build.mjs:59-72` 指向原生轮播校验。
- **Hydrogen 量化验收门禁**：
  1. `verify-architecture.mjs`（`APP_BUDGET = 2600`、全模块 `≤ 900`、`KNOWN_APP_DEPENDENCIES` 清空）PASS；
  2. `verify-parity.mjs`（17/17）、`verify-build.mjs`、`verify-packaging.mjs`、`verify-single-exe.mjs`、`verify-release-artifacts.ps1` 全绿通过。

---

## 5. 17 项能力锚点（`verify-parity.mjs`）与架构约束兼容矩阵

### 5.1 `verify-parity.mjs` 17 项功能锚点逐项核对表

| # | 功能名称 | `verify-parity.mjs` 校验锚点 | 重构后保留载体与兼容设计 | 状态 |
| :-: | :--- | :--- | :--- | :-: |
| 1 | 桌宠动画与形象 | `characterFramesForState` / `PET_CHARACTER_ASSETS` / `petAssetUrl` | `src/petCharacters.ts`、`src/petCharacterAssets.generated.ts`、`src/petAssetBase.ts` 原样保留（供设置页表情墙与聊天头像使用）；Rust `pet_asset_catalog.rs` 同步读取同一外置目录 | ✅ 兼容 |
| 2 | GIF 轮播设置 | `PetGifRotationSettings` / `maltese-gif-settings-expanded` | 岛内设置与独立设置窗口继续挂载 `src/PetGifRotationSettings.tsx`，拖拽排序/回收站撤销写回 `state/settings.json` 并实时热更新原生动画器 | ✅ 兼容 |
| 3 | 主动聊天（含角度去重） | `buildPrompt` / `pickAngle` / `isRepeated` | `src/proactiveChat.ts` 完整保留（供设置页「立即试一句」与单测调用）；Phase 3 `proactive_daemon.rs` 在 Rust 端实现等价规则 | ✅ 兼容 |
| 4 | 主动程度量化 | `proactivePlan` / `describeProactivePlan` | 保留于 `src/proactiveChat.ts` 及设置页滑动条动态文案提示 | ✅ 兼容 |
| 5 | 聊天与思考面板 | `PetChat` / `ChatReasoning` / `local_chat_stream` | 按需挂载的 `panel` 与 `pinned` 窗口承载 `src/PetChat.tsx` + `src/ChatReasoning.tsx`；Rust `local_chat.rs` 保持 `local_chat_stream` 命令不变 | ✅ 兼容 |
| 6 | 待办与归档 | `TodoNotebook` / `focusd-island-todos` | 按需面板承载 `TodoNotebook`；`stateSyncBridge.ts` 保留 `focusd-island-todos` 键名并与 `state/todos-active.json` 实时同步 | ✅ 兼容 |
| 7 | 剪贴板历史 | `ClipboardHistoryPanel` / `clipboard_history` | Rust `clipboard_history.rs` 守护常驻；复制提示走 `NativeCloudBubble`；面板展开挂载 `ClipboardHistoryPanel.tsx` | ✅ 兼容 |
| 8 | 音乐面板与歌词 | `MusicPlayerPanel` / `parseLrc` | Rust `media_control.rs` 常驻监听媒体会话；切歌气泡走原生层；面板展开挂载 `MusicPlayerPanel` 与 `parseLrc` 歌词引擎 | ✅ 兼容 |
| 9 | 视频自动翻页 | `VideoAutomationPanel` / `video_automation` | Rust `video/` 模块与面板 `VideoPage.tsx`（含 `VideoAutomationPanel`）完整保留；自检/发布评论气泡直通 `NativeCloudBubble` | ✅ 兼容 |
| 10 | 快捷入口与路径校验 | `AssistantPanel` / `checkShortcutPath` | `shortcut_hotkeys.rs` 单面板热键按需唤醒面板直达 `AssistantPanel.tsx`；`checkShortcutPath` 与 `ShellExecuteW` 脚本启动器原封不动 | ✅ 兼容 |
| 11 | 插件页与台球 | `PluginsPanel` / `Billiards` / `desktop_icons_move` | `PluginsPanel.tsx`、`Billiards.tsx` 与 `desktop_icons.rs` 保持按需挂载，退出时 `desktop_icons_restore` 守卫不变 | ✅ 兼容 |
| 12 | 固定标签到桌面 | `PinnedPanel` / `pin_page_to_desktop` | `src/PinnedPanel.tsx` 与 `pin_page_to_desktop` 保留；当 `pinned` 显示时独立保活，取消固定（`unpin_page_from_desktop`）后纳入闲置销毁队列 | ✅ 兼容 |
| 13 | 翻译窗口 | `TranslationWindow` / `translation` | `Alt+C` 按需拉起 `TranslationWindow.tsx`；关闭隐藏后超 TTL 自动销毁释放 Renderer，位置记忆存于 Rust 静态缓存 | ✅ 兼容 |
| 14 | 消息（QQ/微信/邮箱） | `qq_mail` / `qq_notifications` / `wechat_reminder_source` | 三个 Rust 守护模块原样常驻，新消息同时推送原生桌宠/`NativeCloudBubble` 与按需打开的 `Messages.tsx` | ✅ 兼容 |
| 15 | 更新链路 | `make-latest-json` / `prepare-release-config` / `updater` | 发布流水线脚本不变；后台自动检查更新迁入 Rust 定时任务，发现新版本弹原生云朵气泡，点开面板展示 `UpdatePanel.tsx` | ✅ 兼容 |
| 16 | 前端外置协议 | `web_protocol` / `register_uri_scheme_protocol` / `get_pet_asset_base` | `web_protocol.rs` 与 `http://maltese.localhost` 协议完整保留供按需 WebView2 加载外置前端产物；`get_pet_asset_base` 与 `pet_asset_catalog` 共用探测链 | ✅ 兼容 |
| 17 | 打包卫生检查 | `verify-packaging` | `scripts/verify-packaging.mjs` 原样保留并每阶段必跑 | ✅ 兼容 |

**`verify-parity.mjs:66-76` 必存关键文件核对**：`src/App.tsx`、`src/PetChat.tsx`、`src/PinnedPanel.tsx`、`src/Billiards.tsx`、`src/proactiveChat.ts`、`src-tauri/src/lib.rs`、`src-tauri/src/web_protocol.rs`、`src-tauri/src/desktop_icons.rs` 共 **8 个关键路径在全部 4 个阶段中 100% 保留**。

### 5.2 全局工程与分发约束兼容矩阵

| 架构/交付约束 | 校验脚本与规则依据 | 本方案合规保障措施 |
| :--- | :--- | :--- |
| **单模块行数预算与防反向依赖** | `scripts/verify-architecture.mjs`<br>（非 App 模块 `≤ 900` 行，禁止反向 import `App.tsx`） | Phase 1 率先拆解既有 3 个超标文件使脚本转绿；新增 TS/Rust 模块全部严控在 `300–750` 行；Phase 4 将 `APP_BUDGET` 从 `9161` 收紧至 `2600` 并清空 `KNOWN_APP_DEPENDENCIES`。 |
| **单文件 EXE 零伴生 DLL** | `scripts/verify-single-exe.mjs`<br>（禁止导入 `WebView2Loader.dll` 或同目录附带 DLL） | MSVC 目标继续静态链接 `WebView2LoaderStatic.lib`；Direct2D / DirectWrite / GDI 仅通过 `windows 0.61` 静态导入 Windows 系统内置 `d2d1.dll`、`dwrite.dll`、`gdi32.dll`、`user32.dll`；GIF 解码使用纯 Rust `image` crate 编译进主二进制。 |
| **打包卫生与禁止动态 `LoadLibrary`** | `scripts/verify-packaging.mjs:67-73`<br>（源码正则扫描禁止 `LoadLibrary[AW](`、临时目录写 exe、非 HKCU 自启） | **严禁在任何新增原生渲染/DPI 代码中手写 `LoadLibraryW` / `GetProcAddress`**，所有 Win32/COM API 一律走 `windows` crate 编译期导入表；自启动保持 `startup_env.rs` 的 `HKCU\...\Run` 逻辑不动。 |
| **构建门禁与 GIF 轮播静态扫描** | `scripts/verify-build.mjs:59-72`<br>（检查 `App.tsx` / `CompanionPet.tsx` / `CursorPet.tsx` 含 `usePetGifRotation`） | Phase 1–3 保留 Feature Flag 前端回退分支期间天然通过；Phase 4 清理旧前端挂件渲染前同步升级 `verify-build.mjs`，新增对 `pet_animator.rs` 原生轮播单测与素材完整性的双重门禁。 |
| **便携 `data/` 布局与数据迁移兼容** | `src-tauri/src/paths.rs`<br>（`MALTESE_DATA_DIR` > `data-dir.txt` > `<exe_dir>/data` > `%LOCALAPPDATA%`） | `AppStateStore`（`<data_root>/state/*.json`）、`island-rect.json` 与自定义 `pet-gifs/` 100% 构建在 `paths::data_root()` 之上，便携版拷走整个文件夹即带走全部设置、待办、聊天记录与桌宠状态（比此前困在 `%LOCALAPPDATA%\...\EBWebView` 更加真正便携！）。 |
| **外置素材 `resources/assets/pets`** | `tauri.conf.json:72-74` + `lib.rs:4320-4341` | `pet_asset_catalog.rs` 完整复用 `resource_dir/assets/pets` → `resource_dir/resources/assets/pets` → `exe_dir/assets/pets` → `exe_dir/resources/assets/pets` 四级候选链（不依赖 `cwd`），全面兼容开发态、NSIS 安装包与便携目录。 |

---

## 6. 量化目标指标（验收基准）

以 Hydrogen 在 `maolouis/fix-startup-webview`（commit `486f502` / `678fba5`）上的实机独立验收数据为基准，制定各阶段硬性量化验收指标：

| 核心指标 | 当前实测基线（Hydrogen 报告） | Phase 1 目标（底座+消债） | Phase 2 目标 🎯（主宠+气泡原生化） | Phase 3 目标（全挂件+主动聊天原生化） | Phase 4 目标（模块化收官） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **单宠待机存活进程数** | **9 个**（主进程 ×1 + `msedgewebview2` ×8） | 9 个（行为不变） | **1 个**（`msedgewebview2` **= 0**） | **1 个**（`msedgewebview2` **= 0**） | **1 个** |
| **单宠待机整树 Private Bytes** | **308.6 – 321.2 MB**（稳态 313.4 MB） | ≤ 320 MB | **20 – 30 MB**（硬门禁 **≤ 35 MB**，**降幅 ≥ 88%**） | **20 – 30 MB** | **≤ 28 MB** |
| **单宠待机整树 Working Set** | **602.7 – 628.6 MB** | ≤ 630 MB | **38 – 55 MB**（**降幅 ≥ 91%**） | **38 – 55 MB** | **≤ 52 MB** |
| **满配待机 Private Bytes**<br>*(主宠+Bongo+4陪伴狗+跟随宠)* | **~520 – 580 MB**（13 个进程） | 同基线 | 单宠 ≤ 35 MB（开启 Bongo/多狗暂走旧窗） | **≤ 42 MB**（**0 个 WebView2 进程，降幅 > 91%**） | **≤ 40 MB** |
| **`System32` 冷启动首帧可见耗时** | **p50 = 413 ms** / p95 = 1,106 ms / max = 2,010 ms | p50 ≤ 450 ms | **p50 ≤ 65 ms / p95 ≤ 120 ms**（提速 **6×+**） | **p50 ≤ 70 ms / p95 ≤ 130 ms** | **p50 ≤ 65 ms** |
| **展开面板响应延迟（热态保活期）** | < 20 ms | < 20 ms | **p50 ≤ 25 ms / p95 ≤ 50 ms** | **p50 ≤ 25 ms / p95 ≤ 50 ms** | **p50 ≤ 25 ms** |
| **展开面板响应延迟（回收后冷建）** | N/A（永不回收） | N/A | **原生占位反馈 ≤ 16 ms**<br>WebView2 接管 **p50 ≤ 380 ms / p95 ≤ 750 ms** | 同左（双击若启用原生卡则 `< 12 ms`） | **p50 ≤ 350 ms** |
| **主进程 GDI / USER 句柄数** | GDI = **35**，USER = **79**（2min 净增 0） | 净增 = 0 | GDI **≤ 45**，USER **≤ 85**（**2h 压测单调净增 = 0**） | GDI **≤ 60**，USER **≤ 100**（**2h 净增 = 0**） | **2h 净增 = 0** |
| **待机 CPU 占用率** | WebView2 动画解码 + 心跳 ~0.4%–1.2% | 同基线 | 静止/睡眠态 **0.00%**；轮播期平均 **< 0.15%** | 满配开启 Bongo 闲置期 **< 0.25%**（消除 50ms IPC） | **< 0.20%** |
| **DWM 重启 / GPU 重置 / 强杀 WebView2** | 闪烁空白后 **~695–2000 ms** 重载恢复；连崩 4 次熔断停机 | 同基线 | **收起态主宠与云朵气泡 0 ms 无感免疫、永不黑屏、永不熔断** | **全部桌宠挂件与通知 0 ms 无感免疫** | 同左 |
| **架构健康度（代码行数）** | `App.tsx` **8,420** / `lib.rs` **7,801** / **3 文件超 900** | **0 超标文件**（`verify-architecture` 退出码 **0**） | 新增模块全 `≤ 700` 行，`App.tsx ≤ 7,600` | 新增模块全 `≤ 600` 行 | `App.tsx ≤ 2,500` / `lib.rs ≤ 1,500` / 全模块 `≤ 900` |

---

## 7. 风险矩阵与需老板拍板的关键取舍

### 7.1 工程技术风险与缓解矩阵

| 风险 ID | 风险描述 | 发生概率 | 影响等级 | 工程缓解措施与兜底回滚机制 |
| :---: | :--- | :---: | :---: | :--- |
| **R1** | 闲置回收后首次点击打开聊天/待办面板存在 ~320–380ms WebView2 冷建期，若无过渡反馈显得“点了慢半拍” | 中 | 中 | 1) 原生桌宠在 `<16ms` 内立刻给出轻跳动画 + 同位置圆角毛玻璃加载骨架卡；2) 热态短保活（默认 3 分钟）覆盖 90%+ 连续交互场景；3) 外置/内嵌 bundle 按路由懒加载（`React.lazy` 拆分重型页面 `VideoPage` / `AgentConsole` / `Billiards`），进一步缩短主面板首帧 JS 解析时间 30%+。 |
| **R2** | 老版本升级至 `AppStateStore` 时，`localStorage` 与 `<data_root>/state/*.json` 迁移不完整或双写竞态导致用户设置/待办回退 | 低 | 高 | 1) Phase 1 采用非破坏性单次迁移（保留原 `EBWebView` 目录不删除），校验关键键（`todos` 条数、`settings` 版本）一致后才标记完成；2) Rust `state_store` 作为唯一落盘权威，带单调递增 `revision` 防旧窗口覆盖；3) `MALTESE_STATE_STORE=0` 可随时无损切回原 `localStorage`。 |
| **R3** | 闲置销毁最后一个 `WebviewWindow` 时触发 Tauri 默认退出，或销毁与用户点击重建在同一时刻相撞引发死锁/空窗口 | 中 | 高 | 1) `RunEvent::ExitRequested` 强制拦截所有非显式托盘退出的关闭事件；2) `window_lifecycle` 的 `destroy` 与 `ensure` 共用同一把 `WINDOW_CREATE_LOCK` 串行互斥，并严格等待 `wait_window_removed` 完成注销后再允许同名重建，编写并发压力单测锁死。 |
| **R4** | 个别手写 GIF89a 素材（局部调色板、`disposal=2/3`）或用户上传 8MB 百帧大图导致原生解码残影或内存冲高 | 中 | 中 | 1) 编写自动化帧比对测试脚本，对仓库内 789 张 GIF 抽检首帧/中帧 Alpha 像素与浏览器解码一致性；2) 展开体积 `> 6 MB` 的大图自动降级至 `StreamingGifPlayer` 逐帧流式合成，单图内存封顶 `< 10 MB`。 |
| **R5** | 双屏异构 DPI（如 100% 主屏拖入 150% 副屏）或自动隐藏任务栏浮出时，原生桌宠与展开 WebView2 面板锚点错位 | 低 | 中 | 1) 原生窗口与面板窗口共用同一个 `GeometryAuthority` `DogSlot` 物理坐标真值；2) 跨 DPI 时 `UpdateLayeredWindow` 原子提交新尺寸与重采样位图；3) 延续现有 `selftest_scenarios` 8 场景不变量校验（容差 `≤ 2px`）。 |
| **R6** | 引入原生图形 API 后触发 Windows Defender 误报或违反单文件 EXE 门禁 | 极低 | 高 | 1) 零 `LoadLibrary`、零反射注入、零外部伴生 DLL，仅使用 `windows` crate 标准导入表链接 `d2d1.dll`/`dwrite.dll`；2) 每阶段构建产物强制通过 `verify-single-exe.mjs`、`verify-packaging.mjs` 与 `verify-release-artifacts.ps1` Defender 实扫。 |

---

### 7.2 需老板拍板的 3 个关键体验与排期取舍（选择题）

以下 3 个问题不涉及底层架构正确性，但直接影响用户交互体感与 Phase 2/3 工期分配，请主控审查通过后交老板拍板勾选：

#### 决策题 1：面板 WebView2 收起后的「闲置自动回收时长（TTL）」默认值
- **[推荐] 选项 A：默认闲置 3 分钟自动销毁回收，并在设置页提供三档可选（极致省内存 15 秒 / 均衡 3 分钟 / 高频办公 10 分钟）**
  - *理由*：用户刚看完待办或回完一句话，常在 1–2 分钟内再次点开确认，3 分钟保活能让连续交互保持 `< 25ms` 秒开；一旦进入专心写代码/看视频/挂机状态，3 分钟后自动释放全部 ~280 MB WebView2 内存。
- **选项 B：收起后 30 秒快速销毁回收**
  - *理由*：挂机内存回落最快，但间隔超过半分钟再次打开面板会有 ~320ms 加载过渡。
- **选项 C：收起即刻销毁（0 秒保活）**
  - *理由*：任何时刻收起即刻归零 WebView2，但每次开关面板均需走 ~320ms 冷建流程。

#### 决策题 2：双击小狗弹出的「悬停互动面板（`mode="hover"`：15 个动作按钮 + 待办/音乐摘要 + 7 个页面快捷入口）」如何演进？
> 注：纯展示型的 `mode="cloud"` 云朵消息气泡已在 Phase 2 直接原生化（不拉起 WebView2）；本题仅针对**用户主动双击小狗**弹出的交互按钮面板。
- **[推荐] 选项 A：Phase 2 先复用按需面板 WebView2 承载（100% 保持现有毛玻璃滚动样式与零工期膨胀），Phase 3 再将高频「互动动作按钮组」抽成轻量原生弹出卡**
  - *理由*：让 Phase 2 最快速度上线拿到 88% 内存下降与防崩溃核心收益；Phase 3 补齐原生快捷卡后，连日常“双击摸头/喂食/哄睡”也实现 `< 10ms` 零 WebView2 响应，只有点「待办/聊天/设置」才拉起面板 WebView2。
- **选项 B：长期保留在按需 WebView2 面板中（与主面板共用 3 分钟闲置回收）**
  - *理由*：永久只维护一套 React/CSS UI，开发与后续改版成本最低；代价仅是挂机超过 3 分钟后的**第一次双击**有 ~320ms 过渡。
- **选项 C：在 Phase 2 一次性用 Direct2D 原生手写完整 `hover` 滚动面板**
  - *理由*：一步到位，但需原生手写自定义滚动容器、按钮悬停态与混合排版，预计拉长 Phase 2 工期约 3–4 天。

#### 决策题 3：收起态「双狗同屏互动场景（踢球 / 互相挥手 / 分身）」在 Phase 2 首期的过渡方式
- **[推荐] 选项 A：Phase 2 首期即在原生分层画布内实现完整多图层合成（主狗 + 伙伴/分身 + 圆球关键帧插值）**
  - *理由*：互动轨迹本质只是 2 张 `84×84`/`112×112` GIF 图层加一个圆点的贝塞尔坐标插值（约 250 行纯数学代码），在 Phase 2 一步做好可保证全部 6 种互动场景与模型情绪标记体验零降级。
- **选项 B：Phase 2 首期先简化为单主狗同情绪 GIF + Q 弹轻跳，双狗同框合成延后至 Phase 3 与原生陪伴狗一并交付**
  - *理由*：Phase 2 渲染器只需处理单图层，首期交付可再提速约 1.5 天；过渡期内「踢球/分身」暂时表现为单只小狗开心跳跃。
