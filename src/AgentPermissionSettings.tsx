// T-46：设置页的 Agent 四档权限卡片。
//
// 生产环境 `allTierEnabled=false`：全部档按钮置灰锁定，后端也会拒绝启用。
// 这里仍完整保留高风险确认弹窗（风险清单 + 勾选 + 输入短语 + 5s 倒计时 +
// 60s 一次性 token），这样独立安全评审签字、打开硬开关后无需重写 UI。

import { useEffect, useMemo, useState } from "react";
import { useTranslation, type Translations } from "./i18n";
import {
  AGENT_PERMISSION_EVENT,
  AGENT_PERMISSION_CONFIRM_TTL_SECONDS,
  AGENT_TIERS,
  formatBytes,
  loadAgentAuditStatus,
  loadAgentPermissionStatus,
  probeAgentPermission,
  requestAllTierConfirm,
  setAgentReadRoots,
  setAgentTier,
  type AgentAuditStatus,
  type AgentPermissionStatus,
  type AgentTier,
  type AllConfirmView,
} from "./agentPermission";
import { AgentAuditLog } from "./AgentAuditLog";
import "./AgentPermissionSettings.css";

function tierLabel(t: Translations, tier: AgentTier): string {
  const copy = t.agentPermission;
  if (tier === "strict") return copy.tierStrict;
  if (tier === "read_only") return copy.tierReadOnly;
  if (tier === "read_write") return copy.tierReadWrite;
  return copy.tierAll;
}

function tierHint(t: Translations, tier: AgentTier): string {
  const copy = t.agentPermission;
  if (tier === "strict") return copy.tierStrictHint;
  if (tier === "read_only") return copy.tierReadOnlyHint;
  if (tier === "read_write") return copy.tierReadWriteHint;
  return copy.tierAllHint;
}

export function AgentPermissionSettings() {
  const t = useTranslation();
  const copy = t.agentPermission;
  const [status, setStatus] = useState<AgentPermissionStatus | null>(null);
  const [audit, setAudit] = useState<AgentAuditStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<AllConfirmView | null>(null);
  const [checked, setChecked] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [countdown, setCountdown] = useState(5);
  const [rootInput, setRootInput] = useState("");
  const [rootBusy, setRootBusy] = useState(false);

  const refresh = () => {
    void loadAgentPermissionStatus("doubao")
      .then(setStatus)
      .catch((reason) => setError(String(reason)));
    void loadAgentAuditStatus()
      .then(setAudit)
      .catch(() => undefined);
  };

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    const unlisten = import("@tauri-apps/api/event").then(({ listen }) =>
      listen(AGENT_PERMISSION_EVENT, () => refresh()),
    );
    return () => {
      window.clearInterval(timer);
      void unlisten.then((off) => off()).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    if (!confirm) return;
    setCountdown(5);
    const timer = window.setInterval(() => {
      setCountdown((value) => (value > 0 ? value - 1 : 0));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [confirm]);

  const tierCopy = useMemo(() => {
    if (!status) return copy.tierStrictHint;
    if (!status.supportedTiers.length) return copy.unsupported;
    if (status.reason) return `${copy.reason}: ${status.reason}`;
    return copy.hint;
  }, [status, copy]);

  const applyTier = async (tier: AgentTier, token?: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const next = await setAgentTier("doubao", tier, {
        allowAll: tier === "all",
        confirmToken: token ?? null,
      });
      setStatus(next);
      setConfirm(null);
      setChecked(false);
      setPhrase("");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };

  const saveRoots = async (paths: string[]) => {
    setRootBusy(true);
    setError(null);
    try {
      const next = await setAgentReadRoots(paths);
      setStatus(next);
      setRootInput("");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setRootBusy(false);
    }
  };

  const addRoot = () => {
    const value = rootInput.trim();
    if (!value || !status || rootBusy) return;
    const exists = status.readRoots.some((item) => item.toLowerCase() === value.toLowerCase());
    if (exists) {
      setError(copy.readRootsDuplicate);
      return;
    }
    void saveRoots([...status.readRoots, value]);
  };

  const chooseTier = (tier: AgentTier) => {
    if (!status || busy) return;
    if (!status.supportedTiers.includes(tier)) {
      setError(copy.unsupported);
      return;
    }
    if (tier === "all") {
      if (!status.allTierEnabled) {
        setError(copy.allLocked);
        return;
      }
      setBusy(true);
      setError(null);
      void requestAllTierConfirm()
        .then((view) => {
          setConfirm(view);
          setCountdown(5);
          setChecked(false);
          setPhrase("");
        })
        .catch((reason) => setError(String(reason)))
        .finally(() => setBusy(false));
      return;
    }
    void applyTier(tier);
  };

  const submitAll = () => {
    if (!confirm || !checked || phrase.trim() !== confirm.phrase || countdown > 0 || busy) return;
    void applyTier("all", confirm.token);
  };

  return (
    <div className="agent-permission">
      <div className="agent-permission__intro">
        <div>
          <strong>{copy.title}</strong>
          <p>{tierCopy}</p>
        </div>
        {status && (
          <span className={`agent-permission__badge agent-permission__badge--${status.tier}`}>
            {tierLabel(t, status.tier)}
          </span>
        )}
      </div>

      <div className="agent-permission__tiers" role="radiogroup" aria-label={copy.title}>
        {AGENT_TIERS.map((tier) => {
          const supported = status?.supportedTiers.includes(tier) ?? tier === "strict";
          const locked = tier === "all" && !(status?.allTierEnabled ?? false);
          const active = status?.tier === tier;
          return (
            <button
              key={tier}
              type="button"
              role="radio"
              aria-checked={active}
              className={`agent-permission__tier${active ? " is-active" : ""}${locked ? " is-locked" : ""}`}
              disabled={busy || !supported || locked}
              onClick={() => chooseTier(tier)}
            >
              <span className="agent-permission__tier-label">
                {tierLabel(t, tier)}
                {locked && <em>{copy.allLockedShort}</em>}
              </span>
              <span className="agent-permission__tier-hint">{tierHint(t, tier)}</span>
            </button>
          );
        })}
      </div>

      <div className="agent-permission__meta">
        <span>
          {copy.workspace}: <code>{status?.workspace ?? "—"}</code>
        </span>
        {status?.updatedAt && <span>{copy.updatedAt}: {status.updatedAt}</span>}
      </div>

      <div className="agent-permission__roots">
        <div>
          <strong>{copy.readRoots}</strong>
          <p>{copy.readRootsHint}</p>
        </div>
        {status?.readRoots.length ? (
          <ul>
            {status.readRoots.map((root) => (
              <li key={root}>
                <code>{root}</code>
                <button
                  type="button"
                  className="sw-secondary"
                  disabled={rootBusy}
                  onClick={() => void saveRoots(status.readRoots.filter((item) => item !== root))}
                >
                  {copy.readRootsRemove}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="agent-permission__roots-empty">{copy.readRootsEmpty}</p>
        )}
        <div className="agent-permission__roots-add">
          <input
            className="sw-input"
            value={rootInput}
            placeholder={copy.readRootsPlaceholder}
            onChange={(event) => setRootInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") addRoot();
            }}
          />
          <button type="button" className="sw-secondary" disabled={rootBusy || !rootInput.trim()} onClick={addRoot}>
            {copy.readRootsAdd}
          </button>
        </div>
      </div>

      <div className="agent-permission__actions">
        <button
          type="button"
          className="sw-secondary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            void probeAgentPermission(true)
              .then(setStatus)
              .catch((reason) => setError(String(reason)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? copy.probing : copy.probe}
        </button>
        {status?.probe && (
          <span className="agent-permission__probe">
            {copy.probeModes(status.probe.currentMode, status.probe.availableModes.join(" / ") || "—")}
          </span>
        )}
      </div>

      <p className="agent-permission__unsupported">{copy.unsupportedHint}</p>
      {error && <p className="agent-permission__error">{error}</p>}

      {audit && (
        <div className="agent-permission__audit-summary">
          <span>{copy.auditFiles(audit.files, audit.records)}</span>
          <span>{copy.auditSize(formatBytes(audit.sizeBytes))}</span>
          <span>{audit.writable ? copy.auditWritable : copy.auditUnwritable}</span>
          <span>{audit.headOk ? copy.auditHeadOk : copy.auditHeadBroken}</span>
        </div>
      )}

      <AgentAuditLog />

      {confirm && (
        <div className="agent-permission__modal" role="dialog" aria-modal="true" aria-label={copy.allConfirmTitle}>
          <div className="agent-permission__dialog">
            <h3>{copy.allConfirmTitle}</h3>
            <p className="agent-permission__risk-title">{copy.allRiskTitle}</p>
            <ul>
              <li>{copy.allRisk1}</li>
              <li>{copy.allRisk2}</li>
              <li>{copy.allRisk3}</li>
              <li>{copy.allRisk4}</li>
            </ul>
            <label className="agent-permission__check">
              <input type="checkbox" checked={checked} onChange={(event) => setChecked(event.currentTarget.checked)} />
              <span>{copy.allConfirmCheck}</span>
            </label>
            <label className="agent-permission__phrase">
              <span>{copy.allConfirmPhrase(confirm.phrase)}</span>
              <input
                className="sw-input"
                value={phrase}
                placeholder={copy.allConfirmPhrasePlaceholder}
                onChange={(event) => setPhrase(event.currentTarget.value)}
              />
            </label>
            <p className="agent-permission__ttl">
              {countdown > 0
                ? copy.allConfirmCountdown(countdown)
                : copy.allConfirmTokenTtl(Math.round(AGENT_PERMISSION_CONFIRM_TTL_SECONDS / 60))}
            </p>
            <div className="agent-permission__dialog-actions">
              <button
                type="button"
                className="sw-secondary"
                onClick={() => {
                  setConfirm(null);
                  setChecked(false);
                  setPhrase("");
                }}
              >
                {copy.allConfirmCancel}
              </button>
              <button
                type="button"
                className="agent-permission__danger"
                disabled={!checked || phrase.trim() !== confirm.phrase || countdown > 0 || busy}
                onClick={submitAll}
              >
                {copy.allConfirmSubmit}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
