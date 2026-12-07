// Orca 监控插件内部设置区。
//
// 统一设置只剩桌宠/主软件通用项；两个 Orca 气泡开关归插件自己管理，
// 存在 `maltese-plugin-ui-settings-v1` 的 `orca-monitor` 命名空间。
import {
  ORCA_MONITOR_PLUGIN_ID,
  resetOrcaPluginBubbleSettings,
  setOrcaBubbleSwitch,
  useOrcaPluginBubbleSettings,
  type OrcaBubbleSettingKey,
} from "./orcaBubbleSettings";
import "./OrcaMonitorSettings.css";

const ROWS: ReadonlyArray<readonly [OrcaBubbleSettingKey, string, string]> = [
  [
    "orcaBubbleTaskDone",
    "Orca「已完成」气泡",
    "任务完成或失败（task_done / task_failed）；关闭后 Orca 页内记录仍保留。",
  ],
  [
    "orcaBubbleNeedsYou",
    "Orca「Needs you」气泡",
    "待审批、待回复（approval / question，含等待条目）；关闭后不弹，记录仍保留。",
  ],
];

function BubbleSwitch({ checked, label, onToggle }: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`orca-switch${checked ? " orca-switch--on" : ""}`}
      onClick={onToggle}
    >
      <span className="orca-switch__knob" />
    </button>
  );
}

export function OrcaMonitorSettings({ onClose }: { onClose: () => void }) {
  const settings = useOrcaPluginBubbleSettings();
  return (
    <section
      className="orca-plugin-settings"
      data-plugin-settings={ORCA_MONITOR_PLUGIN_ID}
      aria-label="Orca 监控设置"
    >
      <header className="orca-plugin-settings__head">
        <div>
          <strong>Orca 监控设置</strong>
          <p>只控制桌宠气泡是否弹出；Orca 页内记录与去重状态仍然保留。</p>
        </div>
        <button type="button" className="orca-button orca-button--ghost" onClick={onClose}>
          收起
        </button>
      </header>

      {ROWS.map(([key, label, hint]) => (
        <label className="orca-plugin-settings__row" key={key}>
          <span>
            <strong>{label}</strong>
            <small>{hint}</small>
          </span>
          <BubbleSwitch
            checked={settings[key]}
            label={label}
            onToggle={() => setOrcaBubbleSwitch(key, !settings[key])}
          />
        </label>
      ))}

      <footer className="orca-plugin-settings__foot">
        <button
          type="button"
          className="orca-button orca-button--ghost"
          onClick={() => resetOrcaPluginBubbleSettings()}
        >
          恢复本插件默认
        </button>
        <small>统一设置里的「恢复默认」不会重置这里的插件设置。</small>
      </footer>
    </section>
  );
}
