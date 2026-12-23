// 跨平台能力开关（T-69）：集中描述 macOS Apple Silicon 内部演示版相对 Windows 桌面版的
// 支持 / 降级 / 隐藏边界。
//
// 设计约束：
// - 本文件零运行时依赖、零第三方包导入，纯函数可在 Node 直接导入测试。
// - 运行时平台来自 navigator；无 navigator（Node 测试、构建期 SSR）或非 macOS 时 isMac=false，
//   所有 Windows 既有能力与入口 100% 保持原行为。
// - 不伪造 Windows 专有后端能力：音乐走 SMTC（无 AppleScript 音乐适配）、消息监听走 Windows
//   通知/任务栏闪烁、刷视频/Orca Monitor/台球依赖 Windows WebView2 或桌面自动化，Mac 一律隐藏入口。

export type PlatformKind = "macos" | "windows" | "linux";

export interface NavigatorLike {
  platform?: string;
  userAgent?: string;
}

export interface PlatformCapabilities {
  /** 原生 D2D 分层小狗窗口（Win32 DirectComposition 分层渲染）。 */
  supportsNativePetRenderer: boolean;
  /** 系统媒体会话（Windows SMTC）音乐面板、波形与进度轮询。 */
  supportsMusicSession: boolean;
  /** AppleScript Music 控制（本次首版未实现，显式保留 false，不伪造）。 */
  supportsAppleScriptMusicControl: boolean;
  /** 小狗刷视频内置浏览器、自动翻页与视频页签/气泡入口。 */
  supportsVideoBrowser: boolean;
  /** Orca Monitor 本机 agent 监控插件窗口与页签。 */
  supportsOrcaMonitor: boolean;
  /** 桌面 computer use 主动操作（保持 T-58 关闭红线，仅平台可用性声明）。 */
  supportsComputerUse: boolean;
  /** 隐藏/恢复 Windows 桌面图标开关。 */
  supportsDesktopIcons: boolean;
  /** 桌面台球插件与页签。 */
  supportsBilliards: boolean;
  /** QQ / 微信桌面通知监听（Windows 通知与任务栏闪烁）。 */
  supportsMessengerNotifications: boolean;
  /** QQ 邮箱 IMAP（跨平台保留，用户手动开启，内部演示按实验能力记录）。 */
  supportsQQMail: boolean;
  /** 剪贴板后台自动监听、历史面板与历史读取（输入框 Cmd+V 原生粘贴不受影响）。 */
  supportsClipboardHistory: boolean;
  /** 剪贴板新增内容气泡提醒。 */
  supportsClipboardBubble: boolean;
  /** Bongo 趴键盘全局按键高亮（依赖 Windows 全局键盘状态轮询）。 */
  supportsBongoKeyboard: boolean;
  /** 跟随鼠标小宠独立 Win32 桌面窗口。 */
  supportsFollowCursor: boolean;
  /** 前台应用 / 进程 / 窗口标题读取（get_active_activity 观察模式与主动聊天状态感知）。 */
  supportsForegroundActivity: boolean;
  /** Windows 前台全屏窗口轮询避让（macOS 由系统全屏 Space 天然隔离，不轮询）。 */
  supportsFullscreenAvoid: boolean;
  /** Windows 开始菜单 / 桌面 .lnk 快捷方式自动识别与目录扫描。 */
  supportsStartAppsScan: boolean;
  /** Agent 状态钩子一键安装（脚本为 PowerShell / .cmd 钩子）。 */
  supportsAgentStatusHooks: boolean;
  /** 抖音 CLI 一键安装（下载并执行 install.ps1 PowerShell 脚本）。 */
  supportsDouyinAutoInstall: boolean;
}

/** 这些内置宿主插件依赖 WebView2 浏览器自动化、Win32 桌面或原生窗口宿主，Mac 首版隐藏。 */
export const WINDOWS_ONLY_PLUGIN_IDS: readonly string[] = Object.freeze([
  "video-automation",
  "orca-monitor",
  "billiards",
]);

/** Mac 上隐藏的内置页签（聊天框 Cmd+V 原生粘贴保留，故只隐藏剪贴板历史面板而非所有剪贴板用途）。 */
export const WINDOWS_ONLY_BUILTIN_TAB_IDS: readonly string[] = Object.freeze([
  "music",
  "clipboard",
]);

/** 供设置说明与文档对照的人类可读降级原因（不写入 UI 报错弹窗）。 */
export const MAC_UNSUPPORTED_REASONS: Readonly<Record<string, string>> = Object.freeze({
  supportsNativePetRenderer: "原生小狗窗口依赖 Win32 Direct2D/DirectComposition 分层渲染，Mac 首版使用 Web 透明置顶窗。",
  supportsMusicSession: "音乐面板依赖 Windows SMTC 媒体会话；首版未接入 AppleScript Music 控制，不伪造歌曲与歌词。",
  supportsAppleScriptMusicControl: "AppleScript 音乐控制需 Apple Events 权限与 Info.plist 用途说明，首版未实现，能力位显式为 false。",
  supportsVideoBrowser: "刷视频自动翻页依赖 WebView2 控制与 Windows 自动化，Mac 隐藏视频插件、页签与气泡入口。",
  supportsOrcaMonitor: "Orca Monitor 首版未适配 macOS 窗口宿主，隐藏入口与自动弹窗。",
  supportsComputerUse: "桌面 computer use 面向 Windows 桌面自动化且不放宽 T-58 关闭红线，macOS 首版不提供。",
  supportsDesktopIcons: "显示桌面图标开关修改 Windows Explorer 桌面，macOS 无对应实现。",
  supportsBilliards: "桌面台球依赖原生窗口宿主与桌面窗口对齐，Mac 隐藏台球插件入口。",
  supportsMessengerNotifications: "QQ/微信消息监听依赖 Windows 通知与任务栏闪烁接口；QQ 邮箱 IMAP 仍可手动开启使用。",
  supportsClipboardHistory: "剪贴板历史自动监听与历史面板首版未在 Mac 开启；聊天输入框 Cmd+V 原生粘贴仍可用。",
  supportsClipboardBubble: "剪贴板新增内容气泡依赖后台历史自动监听，随剪贴板历史一并隐藏。",
  supportsBongoKeyboard: "Bongo 按键高亮依赖 Windows 全局键盘状态轮询。",
  supportsFollowCursor: "跟随鼠标小狗使用 Windows 桌面置顶窗口坐标同步，首版 Mac 隐藏入口。",
  supportsForegroundActivity: "不读取前台进程名或窗口标题，保护隐私且后端已禁用对应轮询接口。",
  supportsFullscreenAvoid: "macOS 全屏 App 独占 Space，Web 桌宠不会遮挡全屏内容，无需 Windows 全屏轮询。",
  supportsStartAppsScan: "开始菜单与 .lnk 快捷方式扫描仅适用于 Windows，保留手动添加 URL/命令入口。",
  supportsAgentStatusHooks: "Agent 钩子安装器生成 Windows PowerShell/.cmd 脚本，macOS 首版不提供一键安装。",
  supportsDouyinAutoInstall: "官方一键安装脚本在首版集成的是 install.ps1；macOS 请按官方指南在终端手动安装。",
});

/** 纯函数平台识别：macOS 判定不依赖 Node process.platform（也兼容 iPadOS 桌面模式 MacIntel）。 */
export function detectPlatformKind(source?: NavigatorLike | null): PlatformKind {
  const nav: NavigatorLike | null | undefined =
    source === undefined
      ? typeof navigator !== "undefined"
        ? (navigator as NavigatorLike)
        : null
      : source;
  if (!nav) return "linux";
  const platform = String(nav.platform ?? "");
  const ua = String(nav.userAgent ?? "");
  if (/^Mac/i.test(platform) || (/Mac OS X/i.test(ua) && !/Windows/i.test(ua))) return "macos";
  if (/^Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
  return "linux";
}

/** 纯函数构建能力表：只有 macOS 触发首版裁剪，其余平台保持 Windows 桌面版全量行为。 */
export function buildPlatformCapabilities(mac: boolean): PlatformCapabilities {
  return {
    supportsNativePetRenderer: !mac,
    supportsMusicSession: !mac,
    supportsAppleScriptMusicControl: false,
    supportsVideoBrowser: !mac,
    supportsOrcaMonitor: !mac,
    supportsComputerUse: !mac,
    supportsDesktopIcons: !mac,
    supportsBilliards: !mac,
    supportsMessengerNotifications: !mac,
    supportsQQMail: true,
    supportsClipboardHistory: !mac,
    supportsClipboardBubble: !mac,
    supportsBongoKeyboard: !mac,
    supportsFollowCursor: !mac,
    supportsForegroundActivity: !mac,
    supportsFullscreenAvoid: !mac,
    supportsStartAppsScan: !mac,
    supportsAgentStatusHooks: !mac,
    supportsDouyinAutoInstall: !mac,
  };
}

/** 指定插件 id 是否应在当前平台展示并允许进入页签 / 插件面板（纯函数可注入 mac 参数测试）。 */
export function isPluginSupportedOnPlatform(pluginId: string, mac: boolean = isMac): boolean {
  if (!mac) return true;
  return !WINDOWS_ONLY_PLUGIN_IDS.includes(pluginId.trim());
}

/** 指定内置页签 id 是否应在当前平台展示（纯函数）。 */
export function isBuiltinTabSupportedOnPlatform(tabId: string, mac: boolean = isMac): boolean {
  if (!mac) return true;
  return !WINDOWS_ONLY_BUILTIN_TAB_IDS.includes(tabId);
}

export const platformKind: PlatformKind = detectPlatformKind();
export const isMac: boolean = platformKind === "macos";

export function isMacOS(): boolean {
  return isMac;
}

export const platformCapabilities: Readonly<PlatformCapabilities> = Object.freeze(
  buildPlatformCapabilities(isMac),
);

export const supportsNativePetRenderer = platformCapabilities.supportsNativePetRenderer;
export const supportsMusicSession = platformCapabilities.supportsMusicSession;
export const supportsAppleScriptMusicControl = platformCapabilities.supportsAppleScriptMusicControl;
export const supportsVideoBrowser = platformCapabilities.supportsVideoBrowser;
export const supportsOrcaMonitor = platformCapabilities.supportsOrcaMonitor;
export const supportsComputerUse = platformCapabilities.supportsComputerUse;
export const supportsDesktopIcons = platformCapabilities.supportsDesktopIcons;
export const supportsBilliards = platformCapabilities.supportsBilliards;
export const supportsMessengerNotifications = platformCapabilities.supportsMessengerNotifications;
export const supportsQQMail = platformCapabilities.supportsQQMail;
export const supportsClipboardHistory = platformCapabilities.supportsClipboardHistory;
export const supportsClipboardBubble = platformCapabilities.supportsClipboardBubble;
export const supportsBongoKeyboard = platformCapabilities.supportsBongoKeyboard;
export const supportsFollowCursor = platformCapabilities.supportsFollowCursor;
export const supportsForegroundActivity = platformCapabilities.supportsForegroundActivity;
export const supportsFullscreenAvoid = platformCapabilities.supportsFullscreenAvoid;
export const supportsStartAppsScan = platformCapabilities.supportsStartAppsScan;
export const supportsAgentStatusHooks = platformCapabilities.supportsAgentStatusHooks;
export const supportsDouyinAutoInstall = platformCapabilities.supportsDouyinAutoInstall;
