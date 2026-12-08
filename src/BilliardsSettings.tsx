// 台球插件内部设置：辅助线开关 + 清台记录管理。
//
// Tab 内轻量卡片和全屏台球窗口共用这一份组件与 store：辅助线开关写在
// `maltese-plugin-ui-settings-v1` 的 `billiards` 命名空间，两边同步。
import { useCallback, useState } from "react";
import { CLEAR_HISTORY_KEY } from "./billiardsPhysics";
import { usePluginUiSettings } from "./plugins/pluginSettingsStore";
import "./BilliardsSettings.css";

export const BILLIARDS_PLUGIN_ID = "billiards";
export const DEFAULT_BILLIARDS_PLUGIN_SETTINGS = { showGuides: true };

export function useBilliardsSettings() {
  return usePluginUiSettings(BILLIARDS_PLUGIN_ID, DEFAULT_BILLIARDS_PLUGIN_SETTINGS);
}

function readClearCount(): number {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(CLEAR_HISTORY_KEY) || "{}");
    if (Array.isArray(parsed?.durationsMs)) return parsed.durationsMs.length;
  } catch {
    // 损坏的历史记录不影响设置面板，按 0 显示。
  }
  return 0;
}

export function BilliardsSettings({ onClose, overlay = false }: {
  onClose?: () => void;
  /** 全屏台球窗口里浮在游戏上方；Tab 内页为普通卡片。 */
  overlay?: boolean;
}) {
  const { settings, update } = useBilliardsSettings();
  const [clearCount, setClearCount] = useState(readClearCount);

  const clearHistory = useCallback(() => {
    try {
      window.localStorage.setItem(CLEAR_HISTORY_KEY, JSON.stringify({ durationsMs: [] }));
    } catch {
      // 存储不可写时至少把显示清掉。
    }
    setClearCount(0);
  }, []);

  return (
    <section
      className={`billiards-settings${overlay ? " billiards-settings--overlay" : ""}`}
      data-plugin-settings={BILLIARDS_PLUGIN_ID}
      aria-label="桌面台球设置"
    >
      <header className="billiards-settings__head">
        <div>
          <strong>桌面台球设置</strong>
          <p>桌面台球在独立全屏窗口中运行，避免搬动桌面图标。</p>
        </div>
        {onClose && (
          <button type="button" className="billiards-settings__close" onClick={onClose}>
            收起
          </button>
        )}
      </header>

      <label className="billiards-settings__row">
        <span>
          <strong>辅助线</strong>
          <small>显示反弹预估与碰撞圈；全屏窗口和主 Tab 共用这一份设置。</small>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={settings.showGuides}
          aria-label="辅助线"
          className={`billiards-switch${settings.showGuides ? " billiards-switch--on" : ""}`}
          onClick={() => update({ showGuides: !settings.showGuides })}
        >
          <span className="billiards-switch__knob" />
        </button>
      </label>

      <div className="billiards-settings__row">
        <span>
          <strong>清台记录</strong>
          <small>{clearCount > 0 ? `本机保留最近 ${clearCount} 次清台用时` : "还没有清台记录"}</small>
        </span>
        <button
          type="button"
          className="billiards-settings__danger"
          disabled={clearCount === 0}
          onClick={clearHistory}
        >
          清空记录
        </button>
      </div>
    </section>
  );
}
