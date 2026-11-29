// WebView2 健康心跳桥接、休眠/锁屏恢复重绘响应与手动软重载快捷键（Bug 2 前端侧）。
// 独立叶子模块：不依赖 App.tsx，避免主组件膨胀。
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

const HEARTBEAT_INTERVAL_MS = 5_000;

let started = false;

function currentWindowLabel(): string {
  try {
    return getCurrentWindow().label || "main";
  } catch {
    return "main";
  }
}

/** 强制触发一次轻量合成层重绘，帮助透明窗口在息屏唤醒/锁屏解锁/DWM 重启后恢复显示。 */
function triggerLightweightRepaint(): void {
  const root = document.documentElement;
  if (!root) return;
  const previous = root.style.opacity;
  root.style.opacity = "0.999";
  window.requestAnimationFrame(() => {
    root.style.opacity = previous;
  });
}

/**
 * 启动 WebView 健康上报与恢复桥接：
 * 1. 每 5 秒向 Rust 上报一次轻量 `webview_heartbeat`（供运行期 Watchdog 判定僵死）；
 * 2. 监听 Rust 下发的 `maltese-force-repaint`，在锁屏/休眠唤醒/显示变更后补一帧重绘；
 * 3. 主窗口支持 `Ctrl+Shift+R` 触发手动重新加载界面兜底。
 */
export function startWebviewHealthBridge(): void {
  if (started || !isTauri()) {
    return;
  }
  started = true;

  const label = currentWindowLabel();
  let seq = 0;

  const sendHeartbeat = () => {
    seq += 1;
    void invoke("webview_heartbeat", { label, seq }).catch(() => undefined);
  };

  sendHeartbeat();
  window.setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);

  void listen("maltese-force-repaint", () => {
    triggerLightweightRepaint();
  }).catch(() => undefined);

  if (label === "main") {
    window.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "r") {
        event.preventDefault();
        void invoke("reload_webview_ui", { label: "main" }).catch(() => {
          window.location.reload();
        });
      }
    });
  }
}
