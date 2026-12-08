// 「抖音运营」插件内部设置区。
//
// 只放界面偏好：作品列表条数与自动刷新间隔。token、登录态和账号资料仍由
// CLI / 插件主页管理，不写进这里。
import { usePluginUiSettings } from "../pluginSettingsStore";

export const DOUYIN_OPEN_CLI_PLUGIN_ID = "douyin-open-cli";
export const DEFAULT_DOUYIN_PLUGIN_SETTINGS = {
  videoLimit: 20,
  autoRefreshMinutes: 0,
};
export type DouyinPluginSettings = typeof DEFAULT_DOUYIN_PLUGIN_SETTINGS;

export function useDouyinPluginSettings() {
  return usePluginUiSettings(DOUYIN_OPEN_CLI_PLUGIN_ID, DEFAULT_DOUYIN_PLUGIN_SETTINGS);
}

const VIDEO_LIMIT_OPTIONS = [10, 20, 50] as const;
const AUTO_REFRESH_OPTIONS: ReadonlyArray<readonly [number, string]> = [
  [0, "关闭"],
  [5, "每 5 分钟"],
  [15, "每 15 分钟"],
];

export function DouyinPluginSettingsCard({ onClose }: { onClose: () => void }) {
  const { settings, update } = useDouyinPluginSettings();
  return (
    <section
      className="douyin-card douyin-settings"
      data-plugin-settings={DOUYIN_OPEN_CLI_PLUGIN_ID}
      aria-label="抖音运营设置"
    >
      <header className="douyin-card__head">
        <div>
          <h2>设置</h2>
          <p className="douyin-muted">只保存界面偏好，不保存 token 或账号资料。</p>
        </div>
        <button type="button" className="douyin-button douyin-button--ghost" onClick={onClose}>
          收起
        </button>
      </header>

      <div className="douyin-settings__row">
        <span>
          <strong>作品列表条数</strong>
          <small>影响「作品数据」读取的 limit，修改后立即刷新。</small>
        </span>
        <div className="douyin-settings__options" role="group" aria-label="作品列表条数">
          {VIDEO_LIMIT_OPTIONS.map((value) => (
            <button
              type="button"
              key={value}
              className={`douyin-button douyin-button--ghost${settings.videoLimit === value ? " is-active" : ""}`}
              aria-pressed={settings.videoLimit === value}
              onClick={() => update({ videoLimit: value })}
            >
              {value}
            </button>
          ))}
        </div>
      </div>

      <div className="douyin-settings__row">
        <span>
          <strong>自动刷新</strong>
          <small>仅在已登录且窗口可见时静默刷新；页面隐藏时跳过。</small>
        </span>
        <div className="douyin-settings__options" role="group" aria-label="自动刷新">
          {AUTO_REFRESH_OPTIONS.map(([value, label]) => (
            <button
              type="button"
              key={value}
              className={`douyin-button douyin-button--ghost${settings.autoRefreshMinutes === value ? " is-active" : ""}`}
              aria-pressed={settings.autoRefreshMinutes === value}
              onClick={() => update({ autoRefreshMinutes: value })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <p className="douyin-muted douyin-settings__hint">
        这些偏好按插件独立保存；统一设置「恢复默认」不会重置这里。
      </p>
    </section>
  );
}
