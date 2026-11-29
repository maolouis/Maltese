# 开机自启动加载失败与长时运行 WebView2 黑屏卡死修复记录

> 分支：`maolouis/fix-startup-webview`（基于 `refactor/external-resources`）

## 1. 根因核实

### Bug 1：开机自启动后无法加载
1. **启动工作目录与 DLL 搜索目录未归一化**（`src-tauri/src/main.rs:4-6`）：
   - Windows 通过 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 拉起程序时，默认工作目录（cwd）为 `C:\Windows\System32`。
   - 原入口未调用 `set_current_dir(exe_dir)` 与 `SetDllDirectoryW(exe_dir)`，导致默认 DLL 搜索和回退到 `current_dir()` 的路径逻辑落在 `System32`。
2. **启动主线程同步派生 `reg.exe` 子进程**（`src-tauri/src/lib.rs:3904-4000`, `7529`）：
   - `.setup()` 中调用 `sync_startup_path()` 同步执行 `Command::new("reg")`，在系统开机高负载期易阻塞主线程，且 `get_launch_at_startup` 会向 stdout 泄漏注册表输出。
3. **路径与首帧兜底缺口**：
   - `paths::default_root` 在无父目录时回退到相对路径 `"data"`（依赖 cwd）；
   - `web_protocol::web_root` 仅探测 `resource_dir/web`，未覆盖 `resources/web` 与 `exe_dir` 布局；
   - `spawn_startup_watchdog` 在 8s 未收到 `frontend_ready` 且主线程存活时仅重复 `show()`，未对卡死的 WebView2 发起重载/重建恢复；
   - 前端 `initPetAssetBase()` 缺少超时保护，`frontend_ready` 仅单次调用无重试。

### Bug 2：长时间在桌面运行后 WebView 黑屏卡死
1. **缺少原生 WebView2 进程崩溃/无响应监听**：未通过 `ICoreWebView2::add_ProcessFailed` 捕获 `BROWSER_PROCESS_EXITED` / `RENDER_PROCESS_EXITED` / `RENDER_PROCESS_UNRESPONSIVE` / `GPU_PROCESS_EXITED` / `FRAME_RENDER_PROCESS_EXITED`，子进程退出或挂起后窗口永久黑屏/空白。
2. **缺少运行期心跳看门狗与熔断器**：WebView2 运行期僵死无任何自愈通道，亦无防无限重启熔断。
3. **缺少电源/锁屏/显示变更/DWM 恢复重绘钩子**：透明分层窗口在休眠唤醒（`WM_POWERBROADCAST`）、锁屏解锁（`WM_WTSSESSION_CHANGE`）、分辨率/DPI 变化（`WM_DISPLAYCHANGE`）、DWM 变更（`WM_DWMCOMPOSITIONCHANGED`）或外壳重启（`TaskbarCreated`）后，DirectComposition 表面丢失无法自动重绑重绘。
4. **长时运行资源与监听泄漏**：
   - `src-tauri/src/media_control.rs`：`on_media_thread` 每次调用（500ms 音频峰值 + 1500ms 媒体状态）都新建/销毁 OS 线程并 `CoInitializeEx`/`CoUninitialize`，8 小时约 7.6 万次线程+COM 启停；
   - `src-tauri/src/lib.rs`：`start_cursor_passthrough_loop` 每 12ms 唤醒一次空循环（8 小时约 240 万次）并永久持有主窗口克隆句柄；
   - 前端多处 `listen()` 异步注册缺少 `disposed` 守卫（`App.tsx`、`Billiards.tsx`、`BongoPet.tsx`、`CompanionPet.tsx`），以及 `usePetGifRotation.ts` 预加载集合无上限增长。

## 2. 修复要点

- **`src-tauri/src/startup_env.rs` + `src-tauri/src/main.rs`**：
  - `main()` 首行执行 `init_early_process_env()`：规范化 `exe` 目录、切换 cwd、调用 `SetDllDirectoryW(exe_dir)` 并写入 `STARTUP_ENV` 启动诊断日志；
  - 用原生 Win32 Registry API（`RegOpenKeyExW` / `RegCreateKeyW` / `RegQueryValueExW` / `RegSetValueExW` / `RegDeleteValueW`）替代 `reg.exe` 子进程读写自启动项；
  - `should_sync_startup_path()` 阻止开发/构建/隔离测试进程（`MALTESE_DATA_DIR` 或 `target/` / `Temp/` / `.tmp` 路径）误改写用户的 `HKCU\...\Run` 自启路径，避免测试产物被清理后下次开机自启指向失效路径。
- **`src-tauri/src/paths.rs` & `src-tauri/src/web_protocol.rs`**：消除相对 cwd 回退，补全外置资源目录候选链。
- **`src-tauri/src/webview_recovery.rs` + `webview_recovery_policy.rs` + `display_surface_watch.rs` + `src/webviewHeartbeat.ts`**：
  - 全窗口（含 `main` 与 `window_factory` 全部懒创建子窗口）挂载 `ICoreWebView2::add_ProcessFailed`；
  - 运行期 5s 轻量心跳 + 20s 失联检测（休眠/锁屏期自动暂停），先软重载再安全重建（主窗口重建期间通过 `RunEvent::ExitRequested` + `api.prevent_exit()` 防进程退出）；
  - 每窗口 60s 内最多 3 次恢复的滑动窗口熔断器与指数退避（`500ms -> 2000ms -> 5000ms`），手动重载可重置熔断；
  - 隐藏顶层 Win32 监听窗口捕获电源/锁屏/显示变更/DWM/TaskbarCreated 事件，触发 `SetIsVisible(false/true)` + `NotifyParentWindowPositionChanged` + `RedrawWindow` + 前端 `maltese-force-repaint`；
  - 托盘新增「重新加载界面」菜单项，主窗口支持 `Ctrl+Shift+R` 手动重载。
- **长时泄漏修复**：
  - `media_control.rs` 改为单常驻 MTA COM 工作线程；
  - 移除 `lib.rs` 空转 12ms 穿透线程，修复 `start_island_drag` 锁探针一致性；
  - 修复前端 `listen()` 异步卸载泄漏并限制 `usePetGifRotation.ts` 预加载缓存大小。
