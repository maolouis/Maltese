// 额度右栏：只展示 status=ok 的 provider；不可用项收成底部一行，全部不可用只留短空态。
// 带 buckets 的 provider（如 Antigravity）按模型组/窗口分开展示：顶层 weekly 只保留
// 各组最大值（Claude 用满时会显示 100%），不能拿它代表 Gemini 的用量。
import type { OrcaRateBucket, OrcaRateLimit, OrcaRateWindow, OrcaUsage as OrcaUsageData } from "./types";
import {
  availableUsageProviders,
  bucketLabel,
  formatClock,
  formatRateReset,
  formatWindow,
  sortBucketsForDisplay,
} from "./orcaClient";

interface Props {
  usage: OrcaUsageData;
  updatedAt: number;
}

const WINDOWS: Array<{ key: "session" | "weekly" | "monthly"; label: string }> = [
  { key: "session", label: "5 小时" },
  { key: "weekly", label: "本周" },
  { key: "monthly", label: "本月" },
];

function meterClass(percent: number | null): string {
  if (percent === null) return "";
  if (percent >= 100) return " is-full";
  if (percent >= 80) return " is-warn";
  return "";
}

function MeterTrack({ percent }: { percent: number | null }) {
  const width = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  return (
    <span className={`orca-meter__track${meterClass(percent)}`} aria-hidden="true">
      <span className="orca-meter__fill" style={{ width: `${width}%` }} />
    </span>
  );
}

function WindowMeter({ label, windowValue }: { label: string; windowValue: OrcaRateWindow | null }) {
  return (
    <div className="orca-meter">
      <span className="orca-meter__label">{label}</span>
      <MeterTrack percent={windowValue?.usedPercent ?? null} />
      <span className="orca-meter__value">{formatWindow(windowValue)}</span>
      <span className="orca-meter__reset">
        {formatRateReset(windowValue?.resetsAt ?? null, windowValue?.resetDescription ?? null)}
      </span>
    </div>
  );
}

function BucketMeter({ bucket }: { bucket: OrcaRateBucket }) {
  const label = bucketLabel(bucket);
  return (
    <div className="orca-bucket">
      <div className="orca-bucket__head">
        <span className="orca-bucket__label" title={label}>{label}</span>
        <span className="orca-bucket__reset">{formatRateReset(bucket.resetsAt, bucket.resetDescription)}</span>
      </div>
      <div className="orca-bucket__row">
        <MeterTrack percent={bucket.usedPercent} />
        <span className="orca-meter__value">{formatWindow(bucket)}</span>
      </div>
    </div>
  );
}

function ProviderCard({ provider }: { provider: OrcaRateLimit }) {
  const buckets = sortBucketsForDisplay(provider.buckets);
  const grouped = buckets.length > 0;
  return (
    <article className="orca-card orca-usage-card">
      <div className="orca-usage-head">
        <div className="orca-usage-provider">
          <h3 className="orca-provider-name">{provider.provider}</h3>
          {provider.planType && <span className="orca-plan-badge">{provider.planType}</span>}
        </div>
        <span className="orca-status-badge"><i className="orca-live-dot" />可用</span>
      </div>
      {grouped ? (
        <div className="orca-buckets" aria-label="分组额度">
          {buckets.map((bucket, index) => (
            <BucketMeter key={`${bucket.name}-${bucket.windowMinutes ?? "?"}-${index}`} bucket={bucket} />
          ))}
        </div>
      ) : (
        <div className="orca-meters">
          {WINDOWS.map(({ key, label }) => (
            <WindowMeter key={key} label={label} windowValue={provider[key]} />
          ))}
        </div>
      )}
      <div className="orca-usage-foot">
        <span>{grouped ? "分组额度 · 已用比例" : "套餐额度 · 已用比例"}</span>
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
