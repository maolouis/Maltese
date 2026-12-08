// 待审批整行：0 条时收成状态条；有 N 条时用同一骨架展开为全宽卡片，不占右栏。
import type { OrcaApprovals as OrcaApprovalsData } from "./types";
import { approvalHeadline, approvalsUnavailable, formatAge, formatClock } from "./orcaClient";

interface Props {
  approvals: OrcaApprovalsData;
  fetchedAt: number;
  highlightedUid: string | null;
  busy: boolean;
  onHighlight: (uid: string) => void;
  onOpenOrca: () => void;
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m3.3 8.2 3 3 6.4-6.4" />
    </svg>
  );
}

export function OrcaApprovals({
  approvals,
  fetchedAt,
  highlightedUid,
  busy,
  onHighlight,
  onOpenOrca,
}: Props) {
  const unavailable = approvalsUnavailable(approvals);
  const hasItems = approvals.items.length > 0;
  const scanned = approvals.scannedBots > 0 ? `已扫描 ${approvals.scannedBots} 个 bot` : "等待 bot 清单";
  const detail = unavailable
    ? `${approvalHeadline(approvals)}，数量可能不完整`
    : hasItems
      ? `${scanned}，${approvals.items.length} 条需要你确认`
      : `${scanned}，没有需要你确认的事项`;

  if (!hasItems && !unavailable) {
    return (
      <section className="orca-approval-strip" aria-label="待审批">
        <span className="orca-strip-check"><CheckIcon /></span>
        <div className="orca-strip-copy">
          <div className="orca-strip-title"><h2>待审批</h2><span className="orca-count-badge">0</span></div>
          <p className="orca-strip-detail">{detail}</p>
        </div>
        <div className="orca-strip-actions">
          <span className="orca-updated">{formatClock(fetchedAt)} 同步</span>
          <button type="button" className="orca-button orca-button--ghost" disabled={busy} onClick={onOpenOrca}>
            打开 Orca
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className={`orca-panel orca-approval-panel${unavailable && !hasItems ? " is-error" : ""}`} aria-label="待审批">
      <header className="orca-panel-head">
        <div>
          <div className="orca-panel-title"><h2>待审批</h2><span className="orca-count-badge">{approvals.items.length}</span></div>
          <p className="orca-panel-sub">{detail}</p>
        </div>
        <button type="button" className="orca-button orca-button--ghost" disabled={busy} onClick={onOpenOrca}>
          打开 Orca
        </button>
      </header>

      {unavailable && <p className="orca-warning" role="status">{approvals.message ?? "部分 bot 不可达"}；待审批数量可能不完整。</p>}

      {!hasItems ? (
        <div className="orca-empty orca-empty--compact orca-empty--error">
          <strong>读取失败</strong>
          <span>{approvals.message ?? "没有读到待审批清单"}</span>
        </div>
      ) : (
        <div className="orca-approval-grid">
          {approvals.items.map((item) => {
            const highlighted = item.uid === highlightedUid;
            return (
              <button
                type="button"
                key={item.uid}
                className={`orca-card orca-approval-card${highlighted ? " is-highlighted" : ""}`}
                onClick={() => onHighlight(item.uid)}
                title="高亮本条；无法精确跳到 Orca 审批条目"
              >
                <span className="orca-card__top">
                  <span className="orca-pill orca-pill--bot">{item.botName}</span>
                  <span className="orca-card__time">{formatAge(item.updatedAt)}</span>
                </span>
                <strong className="orca-card__title" title={item.title}>
                  {item.number !== null ? `#${item.number} ` : ""}{item.title}
                </strong>
                {item.description && <span className="orca-card__desc">{item.description}</span>}
                <span className="orca-card__meta" title={item.chatTitle ?? undefined}>
                  {item.waitText ? `等待：${item.waitText}` : item.chatTitle ?? "Orca 对话"}
                  {item.waitAt ? ` · ${formatClock(item.waitAt)}` : ""}
                </span>
                {highlighted && <span className="orca-flag">已高亮 · 无法精确跳到 Orca 审批条目</span>}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
