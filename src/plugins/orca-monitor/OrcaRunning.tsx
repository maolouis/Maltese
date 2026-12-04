// 运行中列：working Agent；点击回到工作区/终端，无 handle 时只开工作区并提示。

import type { OrcaRunning as OrcaRunningData } from "./types";
import {
  findTerminalForAgent,
  formatAge,
  isFolderWorkspace,
  runningHeadline,
  terminalLabel,
} from "./orcaClient";

interface Props {
  running: OrcaRunningData;
  busyKey: string | null;
  onJump: (agent: OrcaRunningData["agents"][number]) => void;
  onOpenWorktree: (agent: OrcaRunningData["agents"][number]) => void;
}

export function OrcaRunning({ running, busyKey, onJump, onOpenWorktree }: Props) {
  return (
    <section className="orca-column orca-column--running">
      <header className="orca-column__head">
        <div>
          <h3>运行中</h3>
          <span className={`orca-column__meta${running.message ? " is-warning" : ""}`}>
            {runningHeadline(running)}
          </span>
        </div>
        {running.truncated && <span className="orca-pill">工作区已截断</span>}
      </header>

      {running.message && <p className="orca-warning">{running.message}</p>}

      {running.agents.length === 0 ? (
        <div className="orca-empty">
          <strong>暂无运行中的 Agent</strong>
          <span>orca agent list 中没有 working 状态的会话</span>
        </div>
      ) : (
        <ul className="orca-list">
          {running.agents.map((agent, index) => {
            const key =
              agent.orcaSessionId || agent.worktreeId || `${agent.agent}-${index}`;
            const terminal = findTerminalForAgent(agent);
            const folderWorkspace = isFolderWorkspace(agent.worktreeId);
            const busy = busyKey === key || busyKey === `${key}-worktree`;
            return (
              <li key={key}>
                <div className="orca-card orca-agent">
                  <span className="orca-card__top">
                    <span className="orca-pill orca-pill--agent">{agent.agent}</span>
                    <span className="orca-card__time">{formatAge(agent.updatedAt)}</span>
                  </span>
                  <strong className="orca-card__title">
                    {agent.title?.trim() || agent.worktreeName?.trim() || agent.workspace || "未命名会话"}
                  </strong>
                  <span className="orca-card__meta">
                    {agent.worktreeName ?? agent.workspace ?? "未知工作区"}
                    {agent.branch ? ` · ${agent.branch}` : ""}
                  </span>
                  <span className={`orca-terminal${terminal ? "" : " is-missing"}`}>
                    {terminal
                      ? `终端：${terminalLabel(agent)}${terminal.connected ? "" : "（未连接）"}`
                      : "该对话无终端可切"}
                  </span>
                  <span className="orca-actions">
                    <button
                      type="button"
                      className="orca-button"
                      disabled={busy}
                      title={
                        folderWorkspace && !terminal
                          ? "文件夹工作区请在 Orca 侧边栏中打开"
                          : undefined
                      }
                      onClick={() => onJump(agent)}
                    >
                      {busy
                        ? "处理中…"
                        : terminal
                          ? "回到终端"
                          : folderWorkspace
                            ? "Orca 中打开"
                            : "打开工作区"}
                    </button>
                    <button
                      type="button"
                      className="orca-button orca-button--ghost"
                      disabled={busy}
                      title={
                        folderWorkspace ? "文件夹工作区请在 Orca 侧边栏中打开" : undefined
                      }
                      onClick={() => onOpenWorktree(agent)}
                    >
                      {folderWorkspace ? "Orca 侧边栏" : "仅开工作区"}
                    </button>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
