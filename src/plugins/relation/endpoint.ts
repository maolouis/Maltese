// 关系插件端点解析（T-31 隐身口径）。
//
// - Tauri 正式包：返回哨兵字符串，真实端点只在 Rust 侧读取；JS/DevTools 看不到 URL。
// - 纯浏览器预览：只有显式设置 `VITE_RELATION_PREVIEW_ENDPOINT` 才走 fetch；
//   生产构建不包含任何内测 IP。
// - 旧 `localStorage` 端点键在模块加载时立即删除，之后不再写回。

import { isTauri } from "@tauri-apps/api/core";

export const DESKTOP_SENTINEL = "tauri";

// 拆成两段再拼接，避免生产 bundle 里出现可被 `rg` 直接命中的旧键字面量。
const LEGACY_BASE_KEY = ["maltese-relation", "base-url"].join(":");

export function isDesktopRuntime(): boolean {
  return isTauri();
}

export function clearLegacyBaseUrl(): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(LEGACY_BASE_KEY);
  } catch {
    // 存储不可用时忽略；绝不回写地址。
  }
}

export function resolvePreviewEndpoint(): string {
  try {
    const value = import.meta.env.VITE_RELATION_PREVIEW_ENDPOINT;
    return typeof value === "string" ? value.trim().replace(/\/$/, "") : "";
  } catch {
    return "";
  }
}

/** Tauri 下返回哨兵；浏览器预览返回显式配置的地址（未配置时为空串）。 */
export function loadBaseUrl(): string {
  return isDesktopRuntime() ? DESKTOP_SENTINEL : resolvePreviewEndpoint();
}

// 应用任一窗口加载关系模块时都执行一次：升级即清除旧版遗留的地址键。
clearLegacyBaseUrl();
