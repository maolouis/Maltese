// 顶部概览：三个等宽块，只做计数与状态摘要，不承担明细。
import type { OrcaApprovals, OrcaRunning, OrcaUsage } from "./types";
import { availableUsageProviders } from "./orcaClient";

interface Props {
  approvals: OrcaApprovals;
  running: OrcaRunning;
  usage: OrcaUsage;
}

function OverviewIcon({ name }: { name: "approval" | "running" | "usage" }) {
  if (name === "approval") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="8" r="5.7" />
        <path d="M8 4.8v3.4" />
        <path d="M8 10.7h.01" />
      </svg>
    );
  }
  if (name === "running") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.2 2.7 2.4 8l2.8 5.3" />
        <path d="m10.8 2.7 2.8 5.3-2.8 5.3" />
        <path d="M6.1 8h3.8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.6 11.8a2 2 0 0 1-2-2V7.4a2 2 0 0 1 2-2h13" />
      <path d="M2.6 5.4V4.2a1.5 1.5 0 0 1 1.5-1.5h7.2a1.5 1.5 0 0 1 1.5 1.5v1.2" />
      <path d="M2.6 11.8h10.8a1.5 1.5 0 0 0 1.5-1.5V6.9" />
      <path d="M5.4 9.5h3.2" />
    </svg>
  );
}

export function OrcaOverview({ approvals, running, usage }: Props) {
  const available = availableUsageProviders(usage).length;
  const unavailable = Math.max(0, usage.providers.length - available);
  const approvalCount = approvals.items.length;
  const runningCount = running.agents.length;
  const approvalDetail = approvals.message
    ? approvals.message
    : `已扫描 ${approvals.scannedBots} 个 bot · ${approvalCount ? `${approvalCount} 条待确认` : "无待办"}`;
  const runningDetail = running.message
    ? running.message
    : `${runningCount} 个 working 会话 · ${running.truncated ? "工作区已截断" : "终端按需切换"}`;
  const usageDetail = usage.message
    ? usage.message
    : available
      ? `${available} 个 provider · ${unavailable ? `${unavailable} 个不可用已隐藏` : "全部可用"}`
      : `暂无可用额度${unavailable ? ` · ${unavailable} 个不可用已隐藏` : ""}`;

  return (
    <section className="orca-summary" aria-label="概览">
      <article className={`orca-summary-card${approvalCount ? " is-amber" : ""}`}>
        <span className="orca-summary-icon"><OverviewIcon name="approval" /></span>
        <div className="orca-summary-copy">
          <div className="orca-summary-label">待审批</div>
          <div className="orca-summary-detail" title={approvalDetail}>{approvalDetail}</div>
        </div>
        <div className="orca-summary-value">{approvalCount}<small>条</small></div>
      </article>
      <article className="orca-summary-card">
        <span className="orca-summary-icon"><OverviewIcon name="running" /></span>
        <div className="orca-summary-copy">
          <div className="orca-summary-label">运行中</div>
          <div className="orca-summary-detail" title={runningDetail}>{runningDetail}</div>
        </div>
        <div className="orca-summary-value">{runningCount}<small>个</small></div>
      </article>
      <article className="orca-summary-card">
        <span className="orca-summary-icon"><OverviewIcon name="usage" /></span>
        <div className="orca-summary-copy">
          <div className="orca-summary-label">可用额度</div>
          <div className="orca-summary-detail" title={usageDetail}>{usageDetail}</div>
        </div>
        <div className="orca-summary-value">{available}<small>个</small></div>
      </article>
    </section>
  );
}
