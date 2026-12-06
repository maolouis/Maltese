// 额度右栏：只展示 status=ok 的 provider；不可用项收成底部一行，全部不可用只留短空态。
import type { OrcaRateLimit, OrcaRateWindow, OrcaUsage as OrcaUsageData } from "./types";
import { availableUsageProviders, formatClock, formatWindow } from "./orcaClient";

interface Props {
  usage: OrcaUsageData;
  updatedAt: number;
}

const WINDOWS: Array<{ key: "session" | "weekly" | "monthly"; label: string }> = [
  { key: "session", label: "5 小时" },
  { key: "weekly", label: "本周" },
  { key: "monthly", label: "本月" },
];

function meterClass(windowValue: OrcaRateWindow | null): string {
  const percent = windowValue?.usedPercent;
  if (percent === null || percent === undefined) return "";
  if (percent >= 100) return " is-full";
  if (percent >= 80) return " is-warn";
  return "";
}

function WindowMeter({ label, windowValue }: { label: string; windowValue: OrcaRateWindow | null }) {
  const percent = windowValue?.usedPercent;
  const width = percent === null || percent === undefined ? 0 : Math.min(100, Math.max(0, percent));
  const reset =
    windowValue?.resetDescription ?? (windowValue?.resetsAt ? `${formatClock(windowValue.resetsAt)} 重置` : "");
  return (
    <div className="orca-meter">
      <span className="orca-meter__label">{label}</span>
      <span className={`orca-meter__track${meterClass(windowValue)}`} aria-hidden="true">
        <span className="orca-meter__fill" style={{ width: `${width}%` }} />
      </span>
      <span className="orca-meter__value">{formatWindow(windowValue)}</span>
      <span className="orca-meter__reset">{reset || "—"}</span>
    </div>
  );
}

function ProviderCard({ provider }: { provider: OrcaRateLimit }) {
  return (
    <article className="orca-card orca-usage-card">
      <div className="orca-usage-head">
        <div className="orca-usage-provider">
          <h3 className="orca-provider-name">{provider.provider}</h3>
          {provider.planType && <span className="orca-plan-badge">{provider.planType}</span>}
        </div>
        <span className="orca-status-badge"><i className="orca-live-dot" />可用</span>
      </div>
      <div className="orca-meters">
        {WINDOWS.map(({ key, label }) => (
          <WindowMeter key={key} label={label} windowValue={provider[key]} />
        ))}
      </div>
      <div className="orca-usage-foot">
        <span>套餐额度 · 已用比例</span>
        <span>已读取</span>
      </div>
    </article>
  );
}

export function OrcaUsage({ usage, updatedAt }: Props) {
  const available = availableUsageProviders(usage);
  const unavailable = usage.providers.filter((provider) => provider.status !== "ok");
  const empty = usage.allUnavailable || available.length === 0;
  const unavailableNames = unavailable.map((provider) => provider.provider).join("、");

  return (
    <section className="orca-panel orca-usage-panel" aria-label="模型额度">
      <header className="orca-panel-head">
        <div>
          <div className="orca-panel-title"><h2>模型额度</h2><span className="orca-count-badge">{available.length}</span></div>
          <p className="orca-panel-sub">
            仅显示可用 provider · {unavailable.length ? `${unavailable.length} 个不可用已隐藏` : "全部可用"}
          </p>
        </div>
        <div className="orca-panel-side">{formatClock(updatedAt)} 更新</div>
      </header>

      {empty ? (
        <div className="orca-empty orca-empty--compact">
          <strong>暂无可用额度</strong>
          <span>请先在 Orca 中登录可用的模型账号。</span>
        </div>
      ) : (
        <div className="orca-usage-list">
          {available.map((provider) => <ProviderCard key={provider.provider} provider={provider} />)}
        </div>
      )}

      {!empty && unavailable.length > 0 && (
        <div className="orca-usage-collapsed">
          <div className="orca-usage-collapsed__head">
            <span className="orca-usage-collapsed__title">不可用额度 <span className="orca-collapsed-count">{unavailable.length} 个 · 已折叠</span></span>
          </div>
          <p title={unavailableNames}>不占用列表高度。</p>
        </div>
      )}
    </section>
  );
}
