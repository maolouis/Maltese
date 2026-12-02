# 开机自启动加载失败与长时运行 WebView2 黑屏卡死修复记录

> 分支：`refactor/external-resources`（基于该分支的启动/WebView2 修复提交 `0fa5977`、`486f502`）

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

## 3. 二轮复测残余 ~10% 启动卡死取证与根治（2026-11-29）

### 3.1 现场抓包与符号化主线程调用栈
在 `0fa5977` 产物上，Hydrogen 验收复测两次 20 轮 `WorkingDirectory=C:\Windows\System32` 均出现 18/20 通过、2/20 在 `setup:island_ready` 之后主线程永久无响应（`Responding=False`，7 把业务锁 `MUTEX_TRACE` 全部 `free`）。

在 `C:\Users\Administrator\AppData\Local\Temp\maltese-repro-load`（含 `resources\assets\pets`、独立隔离目录、`-WorkingDirectory C:\Windows\System32` + 2 路轻负载 CPU 抖动）下第 1 轮即复现完全一致的挂起，通过 `procdump64.exe -ma` 捕获 144MB 全量转储（`hang-r01.dmp`），并配合同源带行号 PDB（`CARGO_PROFILE_RELEASE_DEBUG=2`）与 `dbghelp.dll` 符号化解析，确认 UI 主线程（`tid=34788`）完整双层重入调用栈如下：

```text
--- 外层 Message::CreateWindow #1（已在 tauri-runtime-wry:4788 持有 web_context.lock() @ 0x190eea58e20） ---
[rsp+0x9a40] tao::platform_impl::windows::event_loop::run_return (event_loop.rs:245)
[rsp+0x6910] tauri_runtime_wry::handle_user_message (tauri-runtime-wry-2.11.4/src/lib.rs:4077, Message::CreateWindow)
[rsp+0x5b68] tauri_runtime_wry::create_webview (tauri-runtime-wry-2.11.4/src/lib.rs:4748 -> 行 4788 获取 web_context.lock())
[rsp+0x4400] wry::webview2::InnerWebView::create_controller -> webview2_com::wait_with_pump (wry-0.55.1/src/webview2/mod.rs:363,414)
[rsp+0x43e8] user32.dll!DispatchMessageA / GetMessageA（WebView2 创建期嵌套 Win32 消息泵）

--- 内层 Message::CreateWindow #2 在 wait_with_pump 期间被重入派发到同一 UI 线程（tid=34788） ---
[rsp+0x3e50] tao::platform_impl::windows::event_loop::public_window_callback (event_loop.rs:921)
[rsp+0x3af0] tao::platform_impl::windows::event_loop::runner::EventLoopRunner::send_event
[rsp+0x2d90] tauri::app::make_run_event_loop_callback (tauri-2.11.5/src/app.rs:1440)
[rsp+0x2620] tauri_runtime_wry::handle_user_message (tauri-runtime-wry-2.11.4/src/lib.rs:4077, Message::CreateWindow)
[rsp+0x1878] tauri_runtime_wry::create_webview (tauri-runtime-wry-2.11.4/src/lib.rs:4748)
[rsp+0x0110] tauri_runtime_wry::create_webview+0x3c83 (tauri-runtime-wry-2.11.4/src/lib.rs:4788 -> 再次调用 web_context.lock()!)
[rsp+0x00b0] std::sys::sync::mutex::futex::Mutex::lock_contended (futex.rs:61)  <-- 同线程自锁！
[rsp+0x0070] KERNELBASE.dll!WaitOnAddress+0x38
[rsp+0x0000] ntdll.dll!RtlWaitOnAddress+0x213
[rip       ] ntdll.dll!ZwWaitForAlertByThreadId+0x14
```

交叉引用验证：锁对象 `0x190eea58e20` 为 `Mutex<HashMap<Option<PathBuf>, WebContext>>`（`state=2` contended、`items=1`），全进程 55 条线程中仅 `tid=34788` 引用该地址，属典型的**同线程不可重入互斥锁自死锁**；同时 `tid=33768` 正卡在 `sync_desktop_extras -> sync_bongo -> window_factory::ensure("bongo-pet") -> attach_window -> window.hwnd()`。

### 3.2 根因机制
1. `tauri-runtime-wry` 的 `WebviewWindowBuilder::build()` 仅通过 `send_user_message(Message::CreateWindow)` 异步投递建窗消息就立即返回，**不等待主线程完成 WebView2 初始化**；
2. 主线程处理 `Message::CreateWindow` 时，在 `create_webview`（`tauri-runtime-wry-2.11.4/src/lib.rs:4788`）全程持有 `context.main_thread.web_context.lock()` 并调用 `wry::webview2` 的 `webview2_com::wait_with_pump(rx)` 泵取 Win32 消息；
3. 冷启动（尤其是每日首次启动/干净隔离配置下 `maltese-greeting-day` 未写入时），前端在同一次挂载提交中并发触发 `show_pet_bubble`（建 `bubble` 窗）、`sync_desktop_extras`（建 `bongo-pet` 窗）及同步命令 `set_island_interaction` / `set_monitor_preferences` / `show_island`（此前直接从主线程同步调用 `desktop_extras::sync_extras_now` / `restore_*`）。一旦两个 `Message::CreateWindow` 重叠进入主线程消息队列，第一个在 `wait_with_pump` 期间重入派发第二个，导致主线程二次加锁 `web_context` 永久自死锁。

### 3.3 根治方案
1. **`src-tauri/src/window_factory.rs`（全局串行建窗 + HWND 物化屏障）**：
   - 新增 `mark_main_thread()` / `is_main_thread()`（在 `lib.rs::run()` 入口登记主线程 ID），阻断任何主线程同步建窗（规避 wry#583 与重入锁）；
   - 新增全局 `WINDOW_CREATE_LOCK` + `IN_FLIGHT_CREATIONS` RAII 计数与 `run_serialized_window_create()`：每次 `WebviewWindowBuilder::build()` 完成后，持续轮询 `window.hwnd()` 直到返回非零句柄（`tauri-runtime-wry` 仅在 `create_window`/`create_webview` 退出并释放 `web_context.lock()` 之后才会执行 `windows.0.insert(window_id, ...)`），确保主线程任意时刻至多执行一个 `Message::CreateWindow`，并在物化完成后再挂载 `webview_recovery::attach_window`。
2. **`src-tauri/src/desktop_extras.rs`（主线程调用自动卸载后台线程）**：
   - `sync_extras_now`、`restore_bongo`、`restore_companion_pets`、`restore_extra_pets` 在检测到 `window_factory::is_main_thread()` 时，先同步更新原子显隐标记，再将窗口创建/排布工作卸载到 `tauri::async_runtime::spawn_blocking`，消除 `set_island_interaction` / `set_monitor_preferences` / `show_island` / `show_island_no_focus` / `set_extra_pets_hidden` / `set_bongo_hidden` 全部主线程同步建窗路径。
3. **`src-tauri/src/webview_recovery.rs` & `src-tauri/src/lib.rs`**：
   - `recreate_main_window` 同样接入 `window_factory::run_serialized_window_create`，防止主窗崩溃重建与子窗创建并发重入；
   - `spawn_startup_watchdog` 在主线程 3s 未响应时落盘 `paths.log`（含 `in_flight_window_creations` 计数），并增加 5s 瞬时高负载宽限复查，若恢复响应且仍无 `frontend_ready` 仍可触发 `StartupTimeout` 自愈。

### 3.4 Windows `--lib` 单测 `0xC0000139` 说明
`tauri_build::build()` 仅向 bin 目标发出 `cargo:rustc-link-arg-bins=.../resource.lib`，Cargo 目前无 `rustc-link-arg-lib-tests` 指令（若改发全局 `rustc-link-arg` 会与 `tauri_build` 重复嵌入资源导致 `CVT1100`）。因此不侵入 `build.rs`，本地/CI 跑 `--lib` 单测时需显式附带 `resource.lib`：

```powershell
$resLib = (Get-ChildItem "$env:CARGO_TARGET_DIR\debug\build\maltese-assistant-*\out\resource.lib" | Select-Object -First 1).FullName
cargo rustc --profile test --lib -- -C "link-arg=$resLib"
```

### 3.5 二轮验证结果
- **Rust 定向单测**：9 模块 **39/39 通过**（新增 `window_factory` 在途守卫与并发串行锁单测）。
- **构建与门禁**：`pnpm build`、`node scripts/verify-parity.mjs`（17/17）、`node scripts/verify-single-exe.mjs`（无 `WebView2Loader.dll` 导入，32 个系统 DLL）全部通过；`verify-architecture.mjs` 无新增超标模块（`App.tsx`=8421 ≤ 9161，改动 Rust 模块均 ≤ 630 行）。
- **`WorkingDirectory=C:\Windows\System32` 隔离冷启动 40 轮（2×20）**：
  - 压力复现组（`maltese-verify-b1-load`，含 `resources\assets\pets` + 2 路 CPU 抖动负载）：**20/20 PASS**，`STARTUP_WATCHDOG=0`，`WINDOW_FACTORY_MAIN_THREAD_REJECTED=0`，`frontend_ready` min=419ms / p50=451ms / max=1936ms；
  - 静默验收组（`maltese-verify-b2-clean`）：**20/20 PASS**，`STARTUP_WATCHDOG=0`，`WINDOW_FACTORY_MAIN_THREAD_REJECTED=0`，`frontend_ready` min=397ms / p50=427ms / max=1020ms；
  - `HKCU\...\Run`（`"E:\Maltese2\maltese-assistant.exe"`）测试前后完全未改写。
- **Bug 2 回归实机验证**：强杀 Renderer（PID 34404）与 GPU（PID 38340）后，`main`、`bongo-pet`、`bubble` 全部自动完成 `com_reload_ok` + `controller_refreshed` 自愈，主进程保持 `alive=True`、`Responding=True`。
