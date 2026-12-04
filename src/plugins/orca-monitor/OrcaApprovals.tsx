// 待审批列：只展示 needs_you items[]；点击仅高亮，明确提示无法精确跳转。

import type { OrcaApprovals as OrcaApprovalsData } from "./types";
import { approvalHeadline, approvalsUnavailable, formatAge, formatClock } from "./orcaClient";

interface Props {
  approvals: OrcaApprovalsData;
  highlightedUid: string | null;
  busy: boolean;
  onHighlight: (uid: string) => void;
  onOpenOrca: () => void;
}

export function OrcaApprovals({
  approvals,
  highlightedUid,
  busy,
  onHighlight,
  onOpenOrca,
}: Props) {
  const unavailable = approvalsUnavailable(approvals);
  const hasItems = approvals.items.length > 0;

  return (
    <section className="orca-column orca-column--approvals">
      <header className="orca-column__head">
        <div>
          <h3>待审批</h3>
          <span className={`orca-column__meta${unavailable ? " is-warning" : ""}`}>
            {approvalHeadline(approvals)}
          </span>
        </div>
        <button type="button" className="orca-button orca-button--ghost" disabled={busy} onClick={onOpenOrca}>
          打开 Orca
        </button>
      </header>

      <p className="orca-hint">条目仅在本页高亮，无法精确跳到 Orca 审批条目。</p>

      {unavailable && (
        <p className="orca-warning" role="status">
          {approvals.message ?? "部分 bot 不可达"}；待审批数量可能不完整。
        </p>
      )}

      {!hasItems ? (
        <div className={`orca-empty${unavailable ? " orca-empty--error" : ""}`}>
          <strong>{unavailable ? "读取失败" : "暂无待审批"}</strong>
          <span>
            {approvals.scannedBots > 0
              ? `已扫描 ${approvals.scannedBots} 个 bot`
              : "等待 Orca 返回 bot 清单"}
          </span>
        </div>
      ) : (
        <ul className="orca-list">
          {approvals.items.map((item) => {
            const highlighted = item.uid === highlightedUid;
            return (
              <li key={item.uid}>
                <button
                  type="button"
                  className={`orca-card orca-approval${highlighted ? " is-highlighted" : ""}`}
                  onClick={() => onHighlight(item.uid)}
                  title="高亮本条；无法精确跳到 Orca 审批条目"
                >
                  <span className="orca-card__top">
                    <span className="orca-pill orca-pill--bot">{item.botName}</span>
                    <span className="orca-card__time">{formatAge(item.updatedAt)}</span>
                  </span>
                  <strong className="orca-card__title">
                    {item.number !== null ? `#${item.number} ` : ""}
                    {item.title}
                  </strong>
                  {item.description && <span className="orca-card__desc">{item.description}</span>}
                  <span className="orca-card__meta">
                    {item.waitText ? `等待：${item.waitText}` : item.chatTitle ?? "Orca 对话"}
                    {item.waitAt ? ` · ${formatClock(item.waitAt)}` : ""}
                  </span>
                  {highlighted && (
                    <span className="orca-flag">已高亮 · 无法精确跳到 Orca 审批条目</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
