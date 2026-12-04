// 运行中面板：working Agent 的 2×2 等高端卡片，统一骨架，点击回到终端/工作区。
import type { OrcaRunning as OrcaRunningData } from "./types";
import {
  findTerminalForAgent,
  formatAge,
  runningHeadline,
  terminalLabel,
} from "./orcaClient";

interface Props {
  running: OrcaRunningData;
  busyKey: string | null;
  onJump: (agent: OrcaRunningData["agents"][number]) => void;
  onOpenWorktree: (agent: OrcaRunningData["agents"][number]) => void;
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.3 5.2a1.4 1.4 0 0 1 1.4-1.4h3l1.2 1.5h3.6a1.4 1.4 0 0 1 1.4 1.4v5.1a1.4 1.4 0 0 1-1.4 1.4H3.7a1.4 1.4 0 0 1-1.4-1.4Z" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8h10" />
      <path d="m9 4 4 4-4 4" />
    </svg>
  );
}

export function OrcaRunning({ running, busyKey, onJump, onOpenWorktree }: Props) {
  return (
    <section className="orca-panel orca-running-panel" aria-label="运行中">
      <header className="orca-panel-head">
        <div>
          <div className="orca-panel-title">
            <h2>运行中</h2>
            <span className="orca-count-badge">{running.agents.length}</span>
          </div>
          <p className="orca-panel-sub">working Agent · 点击卡片回到工作区</p>
        </div>
        <div className="orca-panel-side">
          {running.truncated ? <span className="orca-pill">工作区已截断</span> : "orca agent list"}
        </div>
      </header>

      {running.message && <p className="orca-warning">{running.message}</p>}

      {running.agents.length === 0 ? (
        <div className="orca-empty orca-empty--compact">
          <strong>暂无运行中的 Agent</strong>
          <span>{runningHeadline(running)}</span>
        </div>
      ) : (
        <div className="orca-run-grid">
          {running.agents.map((agent, index) => {
            const key = agent.orcaSessionId || agent.worktreeId || `${agent.agent}-${index}`;
            const terminal = findTerminalForAgent(agent);
            const busy = busyKey === key || busyKey === `${key}-worktree`;
            const workspace = agent.worktreeName ?? agent.workspace ?? "未知工作区";
            const meta = agent.branch ? `${workspace} · ${agent.branch}` : workspace;
            return (
              <article className="orca-card orca-run-card" key={key}>
                <div className="orca-card__top">
                  <span className="orca-identity orca-identity--agent">
                    <i className="orca-identity-mark" />{agent.agent}
                  </span>
                  <span className="orca-card__time">{formatAge(agent.updatedAt)}</span>
                </div>
                <strong className="orca-card__title" title={agent.title ?? undefined}>
                  {agent.title?.trim() || agent.worktreeName?.trim() || agent.workspace || "未命名会话"}
                </strong>
                <span className="orca-card__sub" title={meta}>
                  <FolderIcon /><span>{meta}</span>
                </span>
                <div className="orca-card__spacer" />
                <div className="orca-card__foot">
                  <span className={`orca-foot-status${terminal ? " is-live" : ""}`} title={terminal ? terminalLabel(agent) : undefined}>
                    <i className="orca-live-dot" />
                    {terminal ? `运行中 · ${terminal.connected ? "终端已连接" : "终端未连接"}` : "运行中 · 无终端"}
                  </span>
                  <span className="orca-card__actions">
                    {terminal && (
                      <button type="button" className="orca-link orca-link--muted" disabled={busy} onClick={() => onOpenWorktree(agent)}>
                        工作区
                      </button>
                    )}
                    <button
                      type="button"
                      className="orca-link"
                      disabled={busy}
                      onClick={() => onJump(agent)}
                      title={terminal ? "切到该会话的终端" : "打开该会话的工作区"}
                    >
                      {busy ? "处理中…" : terminal ? "回到终端" : "打开工作区"}
                      <ArrowIcon />
                    </button>
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div className="orca-panel-note">
        <span>仅显示 working 状态的 {running.agents.length} 个会话；done 会话不占用列表。</span>
      </div>
    </section>
  );
}
