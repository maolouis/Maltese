// Orca 监控主页：三栏（待审批 / 运行中 / 模型额度）+ 健康态 + 点击动作。
// 所有跳转只到工作区/终端级；审批条目仅高亮，不做 UI Automation 硬跳。

import { useState } from "react";
import {
  describeHealth,
  errorText,
  findTerminalForAgent,
  formatClock,
  isFolderWorkspace,
  orcaActivateWorktree,
  orcaOpen,
  orcaSwitchTerminal,
} from "./orcaClient";
import { useOrcaSnapshot } from "./useOrcaSnapshot";
import { OrcaApprovals } from "./OrcaApprovals";
import { OrcaRunning } from "./OrcaRunning";
import { OrcaUsage } from "./OrcaUsage";
import type { OrcaRunningAgent } from "./types";
import "./OrcaMonitor.css";

interface Props {
  onNotice?: (notice: string) => void;
}

export function OrcaMonitor({ onNotice }: Props) {
  const { snapshot, refreshing, error, errorAt, refresh } = useOrcaSnapshot(true);
  const [highlightedUid, setHighlightedUid] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openingOrca, setOpeningOrca] = useState(false);

  const showNotice = (message: string) => {
    setNotice(message);
    onNotice?.(message);
  };

  const runWithBusy = async (key: string, task: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await task();
    } catch (actionError) {
      showNotice(errorText(actionError));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenOrca = () => {
    setOpeningOrca(true);
    void orcaOpen()
      .then(() => showNotice("已请求 Orca 窗口"))
      .catch((actionError) => showNotice(errorText(actionError)))
      .finally(() => setOpeningOrca(false));
  };

  const handleHighlight = (uid: string) => {
    setHighlightedUid(uid);
    showNotice("已高亮本条；无法精确跳到 Orca 审批条目");
  };

  const handleJump = (agent: OrcaRunningAgent) => {
    if (!agent.worktreeId) {
      showNotice("该对话没有关联工作区");
      return;
    }
    const terminal = findTerminalForAgent(agent);
    const key = agent.orcaSessionId || agent.worktreeId;
    if (isFolderWorkspace(agent.worktreeId)) {
      // folder 工作区无法通过 CLI activate；有终端时仍允许切终端，否则明确指引。
      if (!terminal) {
        showNotice("这是文件夹工作区，不能从 Maltese 直接打开；请在 Orca 侧边栏中打开。");
        return;
      }
      void runWithBusy(key, async () => {
        await orcaSwitchTerminal(terminal.handle);
        showNotice("已切到终端；文件夹工作区请在 Orca 侧边栏中打开");
      });
      return;
    }
    void runWithBusy(key, async () => {
      await orcaActivateWorktree(agent.worktreeId);
      if (!terminal) {
        showNotice("该对话无终端可切，已打开工作区");
        return;
      }
      await orcaSwitchTerminal(terminal.handle);
      showNotice("已切到终端");
    });
  };

  const handleOpenWorktree = (agent: OrcaRunningAgent) => {
    if (!agent.worktreeId) {
      showNotice("该对话没有关联工作区");
      return;
    }
    if (isFolderWorkspace(agent.worktreeId)) {
      showNotice("这是文件夹工作区，不能从 Maltese 直接打开；请在 Orca 侧边栏中打开。");
      return;
    }
    const key = agent.orcaSessionId || agent.worktreeId;
    void runWithBusy(`${key}-worktree`, async () => {
      await orcaActivateWorktree(agent.worktreeId);
      showNotice("已打开工作区");
    });
  };

  if (!snapshot) {
    return (
      <div className="orca-monitor">
        <header className="orca-head">
          <div className="orca-head__title">
            <h2>Orca 监控</h2>
            <span className={`orca-status orca-status--${error ? "error" : "warn"}`}>
              {error ? "读取失败" : "正在读取…"}
            </span>
          </div>
          <button type="button" className="orca-button" onClick={refresh} disabled={refreshing}>
            {refreshing ? "刷新中…" : "重试"}
          </button>
        </header>
        {error ? (
          <div className="orca-banner orca-banner--error" role="status">
            <div>
              <strong>更新失败 {formatClock(errorAt)}</strong>
              <span>{error}</span>
            </div>
          </div>
        ) : (
          <div className="orca-empty">
            <strong>正在读取 Orca 快照</strong>
            <span>CLI 调用最多等待 30 秒</span>
          </div>
        )}
      </div>
    );
  }

  const health = describeHealth(snapshot.health);

  return (
    <div className="orca-monitor">
      <header className="orca-head">
        <div className="orca-head__title">
          <h2>Orca 监控</h2>
          <span className={`orca-status orca-status--${health.tone}`}>{health.title}</span>
        </div>
        <div className="orca-head__actions">
          <span className="orca-updated">{formatClock(snapshot.fetchedAt)} 更新</span>
          <button type="button" className="orca-button" onClick={refresh} disabled={refreshing}>
            {refreshing ? "刷新中…" : "刷新"}
          </button>
        </div>
      </header>

      {error && (
        <div className="orca-banner orca-banner--error" role="status">
          <div>
            <strong>更新失败 {formatClock(errorAt)}</strong>
            <span>保留上次快照：{error}</span>
          </div>
          <button type="button" className="orca-button orca-button--ghost" onClick={refresh}>
            重试
          </button>
        </div>
      )}

      {health.action && (
        <div className={`orca-banner orca-banner--${health.tone}`} role="status">
          <div>
            <strong>{health.title}</strong>
            <span>{health.detail}</span>
          </div>
          {health.action === "open" ? (
            <button
              type="button"
              className="orca-button"
              disabled={openingOrca}
              onClick={handleOpenOrca}
            >
              {openingOrca ? "启动中…" : "启动 Orca"}
            </button>
          ) : (
            <button type="button" className="orca-button" onClick={refresh} disabled={refreshing}>
              重试
            </button>
          )}
        </div>
      )}

      <div className="orca-columns">
        <OrcaApprovals
          approvals={snapshot.approvals}
          highlightedUid={highlightedUid}
          busy={openingOrca}
          onHighlight={handleHighlight}
          onOpenOrca={handleOpenOrca}
        />
        <OrcaRunning
          running={snapshot.running}
          busyKey={busyKey}
          onJump={handleJump}
          onOpenWorktree={handleOpenWorktree}
        />
        <OrcaUsage usage={snapshot.usage} />
      </div>

      {notice && (
        <div className="orca-toast" role="status">
          {notice}
        </div>
      )}
    </div>
  );
}
