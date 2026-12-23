//! 窗口懒创建：`tauri.conf.json` 只保留 `main`，其余窗口在第一次需要时
//! 用 `WebviewWindowBuilder` 现场创建。
//!
//! 背景：以前 13 个窗口全部写死在 `tauri.conf.json`，Tauri 启动时会同时创建
//! 13 个 WebView2 并各自加载前端 bundle，冷启动时主窗口的首帧 / GIF 解码 /
//! 同步 IPC 都要和其它隐藏窗口抢 CPU 和 IO，握手失败概率被放大。
//!
//! 这里集中维护每个窗口的创建参数（与之前 `tauri.conf.json` 里的配置一一对应），
//! 所有打开窗口的命令都先走 [`ensure`]：已存在就复用，不存在才创建。
//! 窗口 label 必须仍然写在 `capabilities/default.json` 的 `windows` 里，
//! 否则懒创建出来的窗口拿不到 IPC 权限（事件监听 / window API 会被拒绝）。

use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
    thread::{self, ThreadId},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 记录 Tauri/Win32 主事件循环线程 ID，用于在建窗前防御主线程同步建窗（wry#583）。
static MAIN_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();
/// 全局窗口创建串行锁：
/// Windows 下 `tauri-runtime-wry::create_webview` 持有 `context.main_thread.web_context.lock()`
/// 的同时会调用 `webview2_com::wait_with_pump` 泵主线程 Win32 消息。
/// 而 `WebviewWindowBuilder::build()` 只是异步投递 `Message::CreateWindow` 就立刻返回。
/// 若两个 `Message::CreateWindow` 同时在队列里，第一个在 `wait_with_pump` 期间会重入派发第二个，
/// 在同一 UI 线程第二次请求 `web_context.lock()` 导致永久自锁。
/// 通过本锁 + 等待 HWND 落成（`windows.0.insert` 已执行、外层 `web_context.lock()` 已释放），
/// 从根源上保证主线程任意时刻至多执行一个 `Message::CreateWindow`。
static WINDOW_CREATE_LOCK: Mutex<()> = Mutex::new(());
/// 当前正在执行创建与物化等待的窗口数量；非零时禁止绕过串行锁直接返回半成品窗口。
static IN_FLIGHT_CREATIONS: AtomicUsize = AtomicUsize::new(0);

/// 物化等待（`window.hwnd().is_ok()`）的最长超时。
const WINDOW_MATERIALIZE_TIMEOUT: Duration = Duration::from_secs(8);
const WINDOW_MATERIALIZE_POLL: Duration = Duration::from_millis(15);

/// 在 `run()` 入口（主线程）调用一次，登记主事件循环线程 ID。
pub fn mark_main_thread() {
    let _ = MAIN_THREAD_ID.set(thread::current().id());
}

/// 判断当前线程是否为主事件循环线程。
pub fn is_main_thread() -> bool {
    MAIN_THREAD_ID
        .get()
        .is_some_and(|main_id| *main_id == thread::current().id())
}

/// 当前正在建窗并等待物化的窗口计数（供看门狗诊断输出）。
pub fn in_flight_creation_count() -> usize {
    IN_FLIGHT_CREATIONS.load(Ordering::Acquire)
}

struct InFlightCreateGuard;

impl InFlightCreateGuard {
    fn enter() -> Self {
        IN_FLIGHT_CREATIONS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for InFlightCreateGuard {
    fn drop(&mut self) {
        IN_FLIGHT_CREATIONS.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 等待 `Message::CreateWindow` 在主线程真正完成：
/// `tauri-runtime-wry` 只有在 `create_window` / `create_webview` 返回并释放
/// `web_context.lock()` 之后才会把窗口插进 `windows.0`；因此 `window.hwnd()` 返回非零 `Ok`
/// 即可严格证明本轮建窗已退出 `wait_with_pump` 且不再持有 `web_context` 锁。
fn wait_window_materialized(window: &WebviewWindow, label: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        #[cfg(windows)]
        if let Ok(hwnd) = window.hwnd() {
            if !hwnd.0.is_null() {
                return true;
            }
        }
        #[cfg(not(windows))]
        if window.outer_position().is_ok() && window.outer_size().is_ok() {
            return true;
        }
        if Instant::now() >= deadline {
            eprintln!(
                "WINDOW_FACTORY materialize_timeout label={label} timeout_ms={}",
                timeout.as_millis()
            );
            return false;
        }
        thread::sleep(WINDOW_MATERIALIZE_POLL);
    }
}

/// 丢弃建 WebView2 失败后留在 Tauri manager 里的“死壳”窗口。
///
/// `WebviewWindowBuilder::build()` 只把 `Message::CreateWebview` 投递给主线程，
/// 原生 HWND 会先建出来；如果主线程里 WebView2 控制器创建失败，manager 仍会
/// 保留这个窗口。下次 `ensure` 的 `reuse_existing` 会拿到死壳，用户再点也打不开。
/// 这里主动 destroy，让下一次点击能重新创建。
fn discard_window_shell(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        match window.destroy() {
            Ok(()) => eprintln!("WINDOW_FACTORY discard_shell label={label}"),
            Err(error) => {
                eprintln!("WINDOW_FACTORY discard_shell_failed label={label} error={error}")
            }
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while app.get_webview_window(label).is_some() && Instant::now() < deadline {
            thread::sleep(WINDOW_MATERIALIZE_POLL);
        }
        if app.get_webview_window(label).is_some() {
            eprintln!("WINDOW_FACTORY discard_shell_still_registered label={label}");
        }
    }
}

/// 串行执行一次 `WebviewWindowBuilder::build()` 并等待主线程完成 HWND 物化。
/// 返回 `(window, newly_created)`。
pub(crate) fn run_serialized_window_create<F>(
    app: &AppHandle,
    label: &str,
    reuse_existing: bool,
    build_fn: F,
) -> Result<(WebviewWindow, bool), String>
where
    F: FnOnce() -> Result<WebviewWindow, String>,
{
    if is_main_thread() {
        if reuse_existing {
            if let Some(existing) = app.get_webview_window(label) {
                return Ok((existing, false));
            }
        }
        eprintln!("WINDOW_FACTORY_MAIN_THREAD_REJECTED label={label}");
        return Err(format!(
            "refusing to create window {label} synchronously on the main thread"
        ));
    }

    let _lock = WINDOW_CREATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _in_flight = InFlightCreateGuard::enter();

    if reuse_existing {
        if let Some(existing) = app.get_webview_window(label) {
            return Ok((existing, false));
        }
    }

    let window = match build_fn() {
        Ok(window) => window,
        Err(error) => {
            discard_window_shell(app, label);
            return Err(error);
        }
    };
    let materialized = wait_window_materialized(&window, label, WINDOW_MATERIALIZE_TIMEOUT);
    if !materialized {
        crate::paths::startup_log(&format!(
            "WINDOW_FACTORY materialize_incomplete label={label}"
        ));
        // 超时说明主线程还在 `create_webview` / `wait_with_pump` 里，此时 destroy
        // 会和在跑的建窗流程抢同一个 HWND，不能碰；直接返回错误让调用方换 label。
        return Err(format!(
            "window {label} did not materialize (WebView2 controller not ready)"
        ));
    }
    Ok((window, true))
}

/// 窗口的创建参数，字段与 `tauri.conf.json` 的 window 配置逐项对应。
struct WindowSpec {
    label: &'static str,
    title: &'static str,
    url: &'static str,
    width: f64,
    height: f64,
    min_width: Option<f64>,
    min_height: Option<f64>,
    decorations: bool,
    transparent: bool,
    resizable: bool,
    always_on_top: bool,
    skip_taskbar: bool,
    focusable: bool,
    shadow: bool,
    center: bool,
    /// 是否让 Tauri/wry 接管拖放（原生文件拖放处理器）。
    ///
    /// 默认 `true` 时 wry 会在窗口 HWND 上 `RevokeDragDrop` + `RegisterDragDrop`
    /// 自己的 IDropTarget，只处理 `CF_HDROP` 文件拖入，**网页里的 HTML5 拖放事件
    /// （dragstart/dragover/drop）在 Windows 上收不到**。设置窗口里的表情方格墙
    /// 用 Pointer Events 排序，不依赖 HTML5 DnD，这里保持和主窗口一致关掉它，
    /// 免得将来给设置页加网页内拖放时又踩一次。
    drag_drop_enabled: bool,
}

/// 默认值与 `tauri.conf.json` 的默认窗口配置一致（有边框 / 不透明 / 可缩放）。
fn base(
    label: &'static str,
    title: &'static str,
    url: &'static str,
    width: f64,
    height: f64,
) -> WindowSpec {
    WindowSpec {
        label,
        title,
        url,
        width,
        height,
        min_width: None,
        min_height: None,
        decorations: true,
        transparent: false,
        resizable: true,
        always_on_top: false,
        skip_taskbar: false,
        focusable: true,
        shadow: true,
        center: false,
        drag_drop_enabled: true,
    }
}

/// 桌宠浮层窗口的公共配置：无边框、透明、置顶、不进任务栏、不抢焦点。
fn overlay(
    label: &'static str,
    url: &'static str,
    width: f64,
    height: f64,
) -> WindowSpec {
    let mut window_spec = base(label, "", url, width, height);
    window_spec.decorations = false;
    window_spec.transparent = true;
    window_spec.always_on_top = true;
    window_spec.skip_taskbar = true;
    window_spec.focusable = false;
    window_spec.shadow = false;
    window_spec
}

fn translation() -> WindowSpec {
    let mut window_spec = base(
        "translation",
        "Maltese 有道翻译",
        "index.html?window=translation",
        480.0,
        640.0,
    );
    window_spec.min_width = Some(480.0);
    window_spec.min_height = Some(380.0);
    window_spec.decorations = false;
    window_spec.always_on_top = true;
    window_spec.skip_taskbar = true;
    window_spec.shadow = false;
    window_spec
}

/// 桌宠气泡窗的默认逻辑尺寸。
///
/// 宽度从 340 放宽到 400：`.pet-bubble-stage` 左右各留 24px 给云朵尾巴，
/// 互动面板可用 352px；`pet-bubble-panel__links` 三列时每格约 104px，
/// 插件名（「关系（邀请制）」「抖音运营」「Orca 监控」等）可以整字显示。
/// Rust 侧 `show_pet_bubble` 的 hover 分支复用这里的常量，避免窗口与 CSS 预算漂移。
pub(crate) const BUBBLE_DEFAULT_WIDTH: f64 = 400.0;
pub(crate) const BUBBLE_DEFAULT_HEIGHT: f64 = 520.0;

fn bubble() -> WindowSpec {
    overlay(
        "bubble",
        "index.html?window=bubble",
        BUBBLE_DEFAULT_WIDTH,
        BUBBLE_DEFAULT_HEIGHT,
    )
}

/// 设置窗口的候选 label：第一个坏的（建窗时 WebView2 profile 被占，窗口只剩
/// manager 里的死壳且无法移除）就换下一个 label 重建，见 `open_settings_window`。
/// 这些 label 必须同时写进 `capabilities/default.json` 的 windows 列表。
pub const SETTINGS_LABELS: [&str; 3] = ["settings", "settings-retry-1", "settings-retry-2"];

fn settings(label: &'static str) -> WindowSpec {
    let mut window_spec = base(
        label,
        "Maltese · 桌宠设置",
        "index.html?window=settings",
        560.0,
        780.0,
    );
    window_spec.min_width = Some(460.0);
    window_spec.min_height = Some(560.0);
    window_spec.center = true;
    // 设置窗口里嵌着表情轮播方格墙（拖动排序），拖放必须留给网页自己处理。
    window_spec.drag_drop_enabled = false;
    window_spec
}

fn companion(index: u32) -> WindowSpec {
    // 陪伴狗 URL 必须带序号，前端据此选择第几条狗。
    let url = match index {
        1 => "index.html?window=companion&id=1",
        2 => "index.html?window=companion&id=2",
        3 => "index.html?window=companion&id=3",
        _ => "index.html?window=companion&id=4",
    };
    let label = match index {
        1 => "companion-1",
        2 => "companion-2",
        3 => "companion-3",
        _ => "companion-4",
    };
    let mut window_spec = overlay(label, url, 200.0, 180.0);
    window_spec.resizable = false;
    window_spec
}

fn bongo_pet() -> WindowSpec {
    let mut window_spec = overlay("bongo-pet", "index.html?window=bongo", 440.0, 358.0);
    window_spec.resizable = false;
    window_spec
}

fn cursor_pet() -> WindowSpec {
    let mut window_spec = overlay("cursor-pet", "index.html?window=cursor", 120.0, 120.0);
    window_spec.resizable = false;
    window_spec
}

fn plugin() -> WindowSpec {
    let mut window_spec = base(
        "plugin",
        "Maltese · 插件",
        "index.html?window=plugin",
        720.0,
        640.0,
    );
    window_spec.min_width = Some(520.0);
    window_spec.min_height = Some(420.0);
    window_spec
}

fn billiards() -> WindowSpec {
    let mut window_spec = base(
        "billiards",
        "和小狗打台球",
        "index.html?window=billiards",
        1280.0,
        800.0,
    );
    window_spec.decorations = false;
    window_spec.transparent = true;
    window_spec.always_on_top = true;
    window_spec.skip_taskbar = true;
    window_spec.shadow = false;
    window_spec.resizable = false;
    window_spec
}

fn pinned() -> WindowSpec {
    let mut window_spec = base(
        "pinned",
        "固定在桌面的标签页",
        "index.html?window=pinned",
        420.0,
        560.0,
    );
    window_spec.min_width = Some(320.0);
    window_spec.min_height = Some(360.0);
    window_spec.decorations = false;
    window_spec.transparent = true;
    window_spec.always_on_top = true;
    window_spec.shadow = false;
    // 「固定在桌面」= 悬浮小窗，不该进任务栏：否则无边框透明窗口会在任务栏渲染成一个
    // 没有标题/图标的灰框（用户反馈 P1）。skip_taskbar 会让 Windows 打上
    // WS_EX_TOOLWINDOW，同时从 Alt+Tab 列表里移除。
    window_spec.skip_taskbar = true;
    window_spec
}

fn spec_for(label: &str) -> Option<WindowSpec> {
    match label {
        "translation" => Some(translation()),
        "bubble" => Some(bubble()),
        "panel" => { let mut spec = overlay("panel", "index.html?window=panel", 400.0, 520.0); spec.focusable = true; Some(spec) },
        // 设置窗口的备用 label：首个 label 建窗失败（WebView2 profile 被占，
        // manager 里留下无法移除的死壳）时换 label 重建，见 open_settings_window。
        "settings" => Some(settings("settings")),
        "settings-retry-1" => Some(settings("settings-retry-1")),
        "settings-retry-2" => Some(settings("settings-retry-2")),
        "companion-1" => Some(companion(1)),
        "companion-2" => Some(companion(2)),
        "companion-3" => Some(companion(3)),
        "companion-4" => Some(companion(4)),
        "bongo-pet" => Some(bongo_pet()),
        "cursor-pet" => Some(cursor_pet()),
        "plugin" => Some(plugin()),
        "billiards" => Some(billiards()),
        "pinned" => Some(pinned()),
        _ => None,
    }
}

const LAZY_WINDOW_LABELS: [&str; 15] = [
    "panel",
    "translation",
    "bubble",
    "settings",
    "settings-retry-1",
    "settings-retry-2",
    "companion-1",
    "companion-2",
    "companion-3",
    "companion-4",
    "bongo-pet",
    "cursor-pet",
    "plugin",
    "billiards",
    "pinned",
];

/// 已存在就直接返回；不存在就按 [`spec_for`] 现场创建（创建时保持隐藏）。
///
/// **线程要求：绝对不要在主线程上调用。** Windows 下 wry 创建 WebView2 需要
/// 嵌套消息泵，如果从主线程（同步命令 / 事件回调 / 托盘菜单）里一路同步建下来，
/// 窗口 HWND 会建出来但 WebView2 控制器初始化不完：`IsWindowVisible=False`、
/// 子窗口 `Chrome_WidgetWin_0` 是 0×0，表现为「窗口打不开」。
/// 正确做法：`#[tauri::command] async fn`（异步运行时线程）或 `spawn_blocking`
/// / 普通后台线程，让创建消息排进事件循环。Tauri 文档 `WebviewWindowBuilder`
/// 的 Known issues（wry#583）也是这个结论。
pub fn ensure(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    if in_flight_creation_count() == 0 {
        if let Some(window) = app.get_webview_window(label) {
            return Ok(window);
        }
    }
    let (window, created) = run_serialized_window_create(app, label, true, || build(app, label))?;
    if created {
        // 在 HWND 物化完成后再挂载 WebView2 进程崩溃/无响应监听，确保拿到真实非零 HWND。
        crate::webview_recovery::attach_window(app, &window);

        // 设置窗口点 X 只隐藏不销毁，懒创建时也要挂上同样的关闭拦截（含备用 label）。
        if SETTINGS_LABELS.contains(&label) {
            crate::attach_settings_close(&window);
        }
    }
    Ok(window)
}

/// 只在该窗口配置了懒创建参数时创建；创建失败只记日志并返回 `None`，
/// 让调用方按「没有这只额外的狗」继续，不阻断主流程。
pub fn ensure_if_known(app: &AppHandle, label: &str) -> Option<WebviewWindow> {
    match ensure(app, label) {
        Ok(window) => Some(window),
        Err(error) => {
            eprintln!("failed to create window {label}: {error}");
            None
        }
    }
}

/// 懒创建窗口必须和主窗口使用同一个 WebView2 user data folder。
///
/// 主窗口建窗前 `webview_profile_guard` 可能因为 `WEBVIEW2_USER_DATA_FOLDER`
/// 环境变量或 fallback 目录，实际使用了非默认的 profile；而 Tauri 的
/// `prepare_pending_webview` 会给懒创建窗口强行塞默认
/// `%LOCALAPPDATA%\<identifier>`。两者不一致时，新 environment 会因同一
/// WebView2 进程已以不同 profile/options 运行而报 `ERROR_INVALID_STATE`
/// (`0x8007139F`)，窗口只剩原生壳，设置/Bubble 全部 materialize_timeout。
pub(crate) fn webview_data_directory(app: &AppHandle) -> std::path::PathBuf {
    let identifier = app.config().identifier.clone();
    crate::webview_profile_guard::default_webview2_user_data_dir(&identifier)
}

/// 配置里的 `ScrollBarStyle` 与 `WebviewWindowBuilder::scroll_bar_style`
/// 接受的类型不是同一个枚举，手工转一下，保证懒创建窗口和主窗口一致。
pub(crate) fn webview_scroll_bar_style(
    style: tauri::utils::config::ScrollBarStyle,
) -> tauri::webview::ScrollBarStyle {
    match style {
        tauri::utils::config::ScrollBarStyle::FluentOverlay => {
            tauri::webview::ScrollBarStyle::FluentOverlay
        }
        _ => tauri::webview::ScrollBarStyle::Default,
    }
}

fn build(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let Some(window_spec) = spec_for(label) else {
        return Err(format!(
            "window {label} is not configured for lazy creation"
        ));
    };

    let data_dir = webview_data_directory(app);
    eprintln!(
        "WINDOW_FACTORY data_directory label={label} dir={}",
        data_dir.display()
    );

    let mut builder = WebviewWindowBuilder::new(
        app,
        window_spec.label,
        WebviewUrl::App(window_spec.url.into()),
    )
    .title(window_spec.title)
    .inner_size(window_spec.width, window_spec.height)
    .decorations(window_spec.decorations)
    .transparent(window_spec.transparent)
    .resizable(window_spec.resizable)
    .always_on_top(window_spec.always_on_top)
    .skip_taskbar(window_spec.skip_taskbar)
    .focusable(window_spec.focusable)
    .shadow(window_spec.shadow)
    .visible(false)
    .data_directory(data_dir);

    // Tauri 文档明确：Windows 下 `additionalBrowserArgs`、`browserExtensionsEnabled`
    // 或 `scrollBarStyle` 不同的 WebView 必须使用不同的 data directory；反过来，
    // 要和主窗口共用同一个 data directory，就必须把这些选项也复制成主窗口的值。
    // 测试构建会通过 tauri.conf.json 给主窗口加 remote-debugging 参数，懒创建窗口
    // 若仍走 wry 默认参数，就会在同一 profile 上触发 0x8007139F。
    if let Some(main_config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == crate::WINDOW_LABEL)
    {
        if let Some(args) = main_config.additional_browser_args.as_deref() {
            builder = builder.additional_browser_args(args);
        }
        builder = builder
            .browser_extensions_enabled(main_config.browser_extensions_enabled)
            .scroll_bar_style(webview_scroll_bar_style(
                main_config.scroll_bar_style.clone(),
            ));
    }

    if let (Some(min_width), Some(min_height)) = (window_spec.min_width, window_spec.min_height) {
        builder = builder.min_inner_size(min_width, min_height);
    }
    if window_spec.center {
        builder = builder.center();
    }
    if !window_spec.drag_drop_enabled {
        // 见 `WindowSpec::drag_drop_enabled`：关掉原生拖放处理器，网页才收得到拖放。
        builder = builder.disable_drag_drop_handler();
    }

    builder
        .build()
        .map_err(|error| format!("failed to create window {label}: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // P0 防回归：设置窗口与 Bongo 都靠懒创建，配置/参数丢了会出现「设置打不开、Bongo 不出现」。
    #[test]
    fn settings_and_bongo_specs_stay_registered() {
        let settings = spec_for("settings").expect("settings spec");
        assert_eq!(settings.label, "settings");
        assert_eq!(settings.title, "Maltese · 桌宠设置");
        assert_eq!(settings.url, "index.html?window=settings");
        assert!(settings.width >= 460.0 && settings.height >= 560.0);
        assert!(settings.center);

        let bongo = spec_for("bongo-pet").expect("bongo spec");
        assert_eq!(bongo.label, "bongo-pet");
        assert!(bongo.transparent && bongo.always_on_top && !bongo.decorations);
    }

    #[test]
    fn every_spec_has_matching_label_and_url() {
        for label in LAZY_WINDOW_LABELS {
            let window_spec = spec_for(label).expect(label);
            assert_eq!(window_spec.label, label);
            assert!(window_spec.url.starts_with("index.html?window="));
            assert!(window_spec.width > 0.0 && window_spec.height > 0.0);
        }
    }

    #[test]
    fn companion_urls_carry_their_index() {
        for index in 1..=4 {
            let label = format!("companion-{index}");
            let window_spec = spec_for(&label).expect(&label);
            assert_eq!(
                window_spec.url,
                format!("index.html?window=companion&id={index}")
            );
        }
    }

    #[test]
    fn transparent_overlays_do_not_steal_focus() {
        for label in ["bubble", "bongo-pet", "cursor-pet", "companion-1"] {
            let window_spec = spec_for(label).expect(label);
            assert!(window_spec.transparent, "{label}");
            assert!(!window_spec.focusable, "{label}");
            assert!(window_spec.always_on_top, "{label}");
        }
    }

    #[test]
    fn main_is_not_lazily_created() {
        assert!(spec_for("main").is_none());
        assert!(spec_for("nope").is_none());
    }

    /// 设置窗口（和 tauri.conf.json 里的 main）必须关掉原生拖放处理器，否则
    /// Windows 上网页收不到拖动事件，表情方格墙「拖不动」。
    #[test]
    fn settings_disables_native_drag_drop_handler() {
        for label in SETTINGS_LABELS {
            assert!(!spec_for(label).expect(label).drag_drop_enabled, "{label}");
        }
        // 其它窗口没有网页内拖放需求，保持 Tauri 默认（原生文件拖入行为不变）。
        for label in ["translation", "bubble", "plugin", "billiards", "pinned"] {
            assert!(spec_for(label).expect(label).drag_drop_enabled, "{label}");
        }
    }

    /// 设置窗口备用 label：建窗失败换 label 重建时，每个 label 都必须有完整配置
    /// （同一 URL / 尺寸 / 拖放设置），否则重试出来的窗口会缺权限或参数。
    #[test]
    fn settings_retry_labels_share_the_same_spec() {
        let primary = spec_for("settings").expect("settings");
        for label in ["settings-retry-1", "settings-retry-2"] {
            let retry = spec_for(label).expect(label);
            assert_eq!(retry.label, label);
            assert_eq!(retry.url, primary.url);
            assert_eq!(retry.title, primary.title);
            assert_eq!(retry.width, primary.width);
            assert_eq!(retry.height, primary.height);
            assert_eq!(retry.drag_drop_enabled, primary.drag_drop_enabled);
            assert!(retry.center);
        }
    }

    #[test]
    fn in_flight_create_guard_balances_on_drop_and_unwind() {
        let before = in_flight_creation_count();
        {
            let _g1 = InFlightCreateGuard::enter();
            assert_eq!(in_flight_creation_count(), before + 1);
            let _ = std::panic::catch_unwind(|| {
                let _g2 = InFlightCreateGuard::enter();
                assert_eq!(in_flight_creation_count(), before + 2);
                panic!("simulated failure");
            });
            assert_eq!(in_flight_creation_count(), before + 1);
        }
        assert_eq!(in_flight_creation_count(), before);
    }

    #[test]
    fn window_create_lock_serializes_concurrent_callers() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let active = Arc::new(AtomicUsize::new(0));
        let max_concurrent = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let active = Arc::clone(&active);
            let max_concurrent = Arc::clone(&max_concurrent);
            handles.push(thread::spawn(move || {
                let _guard = WINDOW_CREATE_LOCK
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_concurrent.fetch_max(cur, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(15));
                active.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for handle in handles {
            handle.join().expect("worker join");
        }
        assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);
    }
}
