// 模型额度列：只展示 account list 的 rateLimits 中 status=ok 的项；全部不可用时显示简短空态。

import type { OrcaRateLimit, OrcaRateWindow, OrcaUsage as OrcaUsageData } from "./types";
import { availableUsageProviders, formatClock, formatWindow, usageHeadline } from "./orcaClient";

interface Props {
  usage: OrcaUsageData;
}

const WINDOWS: Array<{ key: "session" | "weekly" | "monthly"; label: string }> = [
  { key: "session", label: "5 小时" },
  { key: "weekly", label: "本周" },
  { key: "monthly", label: "本月" },
];

function WindowMeter({ label, window }: { label: string; window: OrcaRateWindow | null }) {
  const percent = window?.usedPercent;
  const width = percent === null || percent === undefined ? 0 : Math.min(100, Math.max(0, percent));
  const reset =
    window?.resetDescription ?? (window?.resetsAt ? `${formatClock(window.resetsAt)} 重置` : "");
  return (
    <div className="orca-meter">
      <span className="orca-meter__label">{label}</span>
      <span className="orca-meter__value">{formatWindow(window)}</span>
      <span className="orca-meter__track" aria-hidden="true">
        <span className="orca-meter__fill" style={{ width: `${width}%` }} />
      </span>
      <span className="orca-meter__reset">{reset || "—"}</span>
    </div>
  );
}

function ProviderCard({ provider }: { provider: OrcaRateLimit }) {
  return (
    <div className="orca-card orca-provider">
      <span className="orca-card__top">
        <span className="orca-pill orca-pill--provider">{provider.provider}</span>
        <span className="orca-pill orca-pill--ok">可用</span>
      </span>
      {provider.planType && <span className="orca-card__meta">套餐：{provider.planType}</span>}
      <div className="orca-meters">
        {WINDOWS.map(({ key, label }) => (
          <WindowMeter key={key} label={label} window={provider[key]} />
        ))}
      </div>
    </div>
  );
}

export function OrcaUsage({ usage }: Props) {
  const available = availableUsageProviders(usage);
  const empty = usage.allUnavailable || available.length === 0;
  return (
    <section className="orca-column orca-column--usage">
      <header className="orca-column__head">
        <div>
          <h3>模型额度</h3>
          <span className={`orca-column__meta${empty ? " is-warning" : ""}`}>
            {usageHeadline(usage)}
          </span>
        </div>
        <span className="orca-pill">只读</span>
      </header>

      {empty ? (
        <div className="orca-empty orca-empty--error">
          <strong>暂无可用额度</strong>
          <span>
            {usage.message && usage.message !== "未登录/额度不可用"
              ? usage.message
              : "请先在 Orca 中登录可用的模型账号。"}
          </span>
        </div>
      ) : (
        <ul className="orca-list">
          {available.map((provider) => (
            <li key={provider.provider}>
              <ProviderCard provider={provider} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
