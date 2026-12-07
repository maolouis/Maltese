// Orca 监控主页：顶部概览 + 待审批整行 + 运行中 2×2 + 额度右栏。
// 数据只来自 orca CLI 只读快照；审批仅高亮，跳转只到工作区/终端级。
import { useEffect, useRef, useState } from "react";
import {
  describeHealth,
  errorText,
  findTerminalForAgent,
  formatClock,
  isFolderWorkspace,
  orcaOpenWorktree,
  orcaOpen,
  orcaSwitchTerminal,
} from "./orcaClient";
import { useOrcaSnapshot } from "./useOrcaSnapshot";
import { OrcaOverview } from "./OrcaOverview";
import { OrcaApprovals } from "./OrcaApprovals";
import { OrcaRunning } from "./OrcaRunning";
import { OrcaUsage } from "./OrcaUsage";
import { OrcaMonitorSettings } from "./OrcaMonitorSettings";
import { ORCA_MONITOR_PLUGIN_ID } from "./orcaBubbleSettings";
import { consumePluginSettingsRequest, usePluginSettingsRequest } from "../pluginSettingsRequest";
import type { OrcaRunningAgent, OrcaSnapshot } from "./types";
import "./OrcaMonitor.css";
import "./OrcaPanels.css";

interface Props {
  onNotice?: (notice: string) => void;
  /** 仅用于排版样张渲染；产品运行时始终读实时快照。 */
  snapshotOverride?: OrcaSnapshot;
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8" />
      <path d="M13.7 2.8v3.1h-3.1" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.5 3.5l1.2 1.2M11.3 11.3l1.2 1.2M12.5 3.5l-1.2 1.2M4.7 11.3l-1.2 1.2" />
    </svg>
  );
}

function TopBar({ snapshot, version, updatedAt, healthTitle, tone, refreshing, settingsOpen, onRefresh, onToggleSettings }: {
  snapshot: boolean;
  version: string;
  updatedAt: number;
  healthTitle: string;
  tone: string;
  refreshing: boolean;
  settingsOpen: boolean;
  onRefresh: () => void;
  onToggleSettings: () => void;
}) {
  return (
    <header className="orca-page-head">
      <div className="orca-brand">
        <span className="orca-brand-mark">O</span>
        <div>
          <h1>Orca 监控</h1>
          <p>本机 · Orca {snapshot ? version : "读取中"}</p>
        </div>
      </div>
      <div className="orca-head-right">
        {snapshot && <span className={`orca-health orca-health--${tone}`}><i className="orca-dot" />{healthTitle}</span>}
        {snapshot && <span className="orca-updated">{formatClock(updatedAt)} 更新</span>}
        <button
          type="button"
          className={`orca-refresh${settingsOpen ? " orca-refresh--active" : ""}`}
          aria-label="Orca 监控设置"
          aria-expanded={settingsOpen}
          title="Orca 监控设置"
          onClick={onToggleSettings}
        >
          <GearIcon />{settingsOpen ? "收起设置" : "设置"}
        </button>
        <button type="button" className="orca-refresh" onClick={onRefresh} disabled={refreshing}>
          <RefreshIcon />{refreshing ? "刷新中…" : "刷新"}
        </button>
      </div>
    </header>
  );
}

export function OrcaMonitor({ onNotice, snapshotOverride }: Props) {
  const live = useOrcaSnapshot(snapshotOverride === undefined);
  const snapshot = snapshotOverride ?? live.snapshot;
  const [highlightedUid, setHighlightedUid] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openingOrca, setOpeningOrca] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocusNonce, setSettingsFocusNonce] = useState(0);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const settingsRequest = usePluginSettingsRequest(ORCA_MONITOR_PLUGIN_ID);

  const toggleSettings = () => {
    setSettingsOpen((open) => !open);
    setSettingsFocusNonce((nonce) => nonce + 1);
  };

  // 卡片 / 独立窗口的「设置」意图：展开设置卡、消费 nonce，避免再次进入时重开。
  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsOpen(true);
    setSettingsFocusNonce(settingsRequest.nonce);
    consumePluginSettingsRequest(ORCA_MONITOR_PLUGIN_ID, settingsRequest.nonce);
  }, [settingsRequest]);

  useEffect(() => {
    if (!settingsOpen || settingsFocusNonce === 0) return;
    const node = settingsRef.current;
    if (!node) return;
    node.scrollIntoView({ block: "nearest" });
    node.querySelector<HTMLElement>("button[role='switch']")?.focus();
  }, [settingsOpen, settingsFocusNonce]);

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
      // 回到终端不需要激活工作区；folder 没有终端时再尝试解析成 Git 工作树。
      if (terminal) {
        void runWithBusy(key, async () => {
          await orcaSwitchTerminal(terminal.handle);
          showNotice("已切到终端");
        });
        return;
      }
      void runWithBusy(key, async () => {
        await orcaOpenWorktree(agent.worktreeId);
        showNotice("已打开工作区（Git 工作树）；该对话无终端可切");
      });
      return;
    }
    void runWithBusy(key, async () => {
      await orcaOpenWorktree(agent.worktreeId);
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
    const key = agent.orcaSessionId || agent.worktreeId;
    void runWithBusy(`${key}-worktree`, async () => {
      await orcaOpenWorktree(agent.worktreeId);
      showNotice("已打开工作区");
    });
  };

  if (!snapshot) {
    const error = live.error;
    return (
      <div className="orca-monitor orca-monitor--loading">
        <TopBar
          snapshot={false}
          version="读取中"
          updatedAt={0}
          healthTitle={error ? "读取失败" : "正在读取…"}
          tone={error ? "error" : "warn"}
          refreshing={live.refreshing}
          settingsOpen={settingsOpen}
          onToggleSettings={toggleSettings}
          onRefresh={live.refresh}
        />
        {settingsOpen && (
          <div ref={settingsRef}>
            <OrcaMonitorSettings onClose={toggleSettings} />
          </div>
        )}
        {error ? (
          <div className="orca-banner orca-banner--error" role="status">
            <div><strong>更新失败 {formatClock(live.errorAt)}</strong><span>{error}</span></div>
          </div>
        ) : (
          <div className="orca-empty orca-empty--loading">
            <strong>正在读取 Orca 快照</strong>
            <span>CLI 调用最多等待 30 秒</span>
          </div>
        )}
      </div>
    );
  }

  const health = describeHealth(snapshot.health);
  const version = snapshot.health.appVersion ?? "版本未知";
  const showError = snapshotOverride === undefined && live.error;

  return (
    <div className="orca-monitor">
      <TopBar
        snapshot
        version={version}
        updatedAt={snapshot.fetchedAt}
        healthTitle={health.title}
        tone={health.tone}
        refreshing={live.refreshing}
        settingsOpen={settingsOpen}
        onToggleSettings={toggleSettings}
        onRefresh={live.refresh}
      />

      {settingsOpen && (
        <div ref={settingsRef}>
          <OrcaMonitorSettings onClose={toggleSettings} />
        </div>
      )}

      {showError && (
        <div className="orca-banner orca-banner--error" role="status">
          <div><strong>更新失败 {formatClock(live.errorAt)}</strong><span>保留上次快照：{live.error}</span></div>
          <button type="button" className="orca-button orca-button--ghost" onClick={live.refresh}>重试</button>
        </div>
      )}

      {health.action && (
        <div className={`orca-banner orca-banner--${health.tone}`} role="status">
          <div><strong>{health.title}</strong><span>{health.detail}</span></div>
          {health.action === "open" ? (
            <button type="button" className="orca-button" disabled={openingOrca} onClick={handleOpenOrca}>
              {openingOrca ? "启动中…" : "启动 Orca"}
            </button>
          ) : (
            <button type="button" className="orca-button" onClick={live.refresh} disabled={live.refreshing}>重试</button>
          )}
        </div>
      )}

      <OrcaOverview approvals={snapshot.approvals} running={snapshot.running} usage={snapshot.usage} />

      <OrcaApprovals
        approvals={snapshot.approvals}
        fetchedAt={snapshot.fetchedAt}
        highlightedUid={highlightedUid}
        busy={openingOrca}
        onHighlight={handleHighlight}
        onOpenOrca={handleOpenOrca}
      />

      <div className="orca-dashboard">
        <OrcaRunning
          running={snapshot.running}
          busyKey={busyKey}
          onJump={handleJump}
          onOpenWorktree={handleOpenWorktree}
        />
        <OrcaUsage usage={snapshot.usage} updatedAt={snapshot.fetchedAt} />
      </div>

      {notice && <div className="orca-toast" role="status">{notice}</div>}
    </div>
  );
}
