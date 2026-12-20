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
  probeIsAutoOnly,
  requestAllTierConfirm,
  startAllTierConfirm,
  setAgentReadRoots,
  setAgentTier,
  tierSupported,
  applyProbeResult,
  type AgentAuditStatus,
  type AgentPermissionStatus,
  type AgentTier,
  type AllConfirmSessionView,
} from "./agentPermission";
import { AgentAuditLog } from "./AgentAuditLog";
import "./AgentPermissionSettings.css";

const CLI_IDS = ["doubao", "dsh", "local"] as const;
type CliId = (typeof CLI_IDS)[number];

function cliLabel(copy: Translations["agentPermission"], cliId: CliId): string {
  if (cliId === "doubao") return copy.cliDoubao;
  if (cliId === "dsh") return copy.cliDsh;
  return copy.cliLocal;
}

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
  const [cliId, setCliId] = useState<CliId>("doubao");
  const [status, setStatus] = useState<AgentPermissionStatus | null>(null);
  const [audit, setAudit] = useState<AgentAuditStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<AllConfirmSessionView | null>(null);
  const [checked, setChecked] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [phrase, setPhrase] = useState("");
  const [countdown, setCountdown] = useState(5);
  const [rootInput, setRootInput] = useState("");
  const [rootBusy, setRootBusy] = useState(false);

  const refresh = () => {
    void loadAgentPermissionStatus(cliId)
      .then(setStatus)
      .catch((reason) => setError(String(reason)));
    void loadAgentAuditStatus()
      .then(setAudit)
      .catch(() => undefined);
    setRefreshKey((current) => current + 1);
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
  }, [cliId]);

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
    if (!status.supportedTiers?.length) return copy.unsupported;
    if (cliId !== "doubao") return copy.fixedStrictHint;
    if (status.reason === "auto_only") return copy.autoOnlyNotice;
    if (status.reason === "audit_unwritable") return copy.auditUnwritableHint;
    if (status.reason) return `${copy.reason}: ${status.reason}`;
    if (probeIsAutoOnly(status.probe)) return copy.autoOnlyNotice;
    return copy.hint;
  }, [status, copy, cliId]);

  const applyTier = async (tier: AgentTier, token?: string | null) => {
    setBusy(true);
    setError(null);
    try {
      if (cliId !== "doubao") {
        setError(copy.fixedStrictHint);
        return;
      }
      const next = await setAgentTier(cliId, tier, {
        confirmToken: token ?? null,
      });
      setStatus(next);
      setConfirm(null);
      setChecked(false);
      setPhrase("");
    } catch (reason) {
      setError(String(reason));
      setConfirm(null);
      setChecked(false);
      setPhrase("");
      // 失败时不能用旧状态继续高亮未生效档位；回读后端权威状态。
      refresh();
    } finally {
      setBusy(false);
    }
  };

  const saveRoots = async (paths: string[]) => {
    if (cliId !== "doubao") return;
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
    const exists = (status.readRoots ?? []).some((item) => item.toLowerCase() === value.toLowerCase());
    if (exists) {
      setError(copy.readRootsDuplicate);
      return;
    }
    void saveRoots([...(status.readRoots ?? []), value]);
  };

  const chooseTier = (tier: AgentTier) => {
    if (!status || busy || cliId !== "doubao") return;
    if (!tierSupported(status, tier)) {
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
      void startAllTierConfirm()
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

  const submitAll = async () => {
    if (!confirm || !checked || phrase.trim() !== confirm.phrase || countdown > 0 || busy) return;
    setBusy(true);
    try {
      const result = await requestAllTierConfirm(confirm.sessionId, checked, phrase);
      await applyTier("all", result.token);
    } catch (reason) {
      setError(String(reason));
      setConfirm(null);
      setChecked(false);
      setPhrase("");
    } finally { setBusy(false); }
  };

  const probeView = status?.probe && Array.isArray(status.probe.availableModes) ? status.probe : null;
  const autoOnly = probeIsAutoOnly(probeView) || status?.reason === "auto_only";
  const fixedCli = cliId !== "doubao";
  const switchCli = (next: CliId) => {
    if (next === cliId) return;
    setStatus(null);
    setError(null);
    setConfirm(null);
    setChecked(false);
    setPhrase("");
    setCliId(next);
  };

  return (
    <div className="agent-permission">
      <div className="agent-permission__cli-tabs" role="tablist" aria-label={copy.cliTabsLabel}>
        {CLI_IDS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={cliId === id}
            className={`agent-permission__cli-tab${cliId === id ? " is-active" : ""}${id !== "doubao" ? " is-fixed" : ""}`}
            onClick={() => switchCli(id)}
          >
            {cliLabel(copy, id)}
            {id !== "doubao" && <em>{copy.fixedStrict}</em>}
          </button>
        ))}
      </div>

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
      {status?.needsReconfirmation && <p className="agent-permission__error">{copy.needsReconfirmation}</p>}

      <div className="agent-permission__tiers" role="radiogroup" aria-label={copy.title}>
        {AGENT_TIERS.map((tier) => {
          const supported = status ? tierSupported(status, tier) : tier === "strict";
          const locked = tier === "all" && !(status?.allTierEnabled ?? false);
          const active = status?.tier === tier;
          const autoDisabled = autoOnly && (tier === "read_only" || tier === "read_write");
          return (
            <button
              key={tier}
              type="button"
              role="radio"
              aria-checked={active}
              aria-disabled={locked || !supported || autoDisabled || fixedCli}
              className={`agent-permission__tier${active ? " is-active" : ""}${locked ? " is-locked" : ""}${autoDisabled ? " is-auto-disabled" : ""}`}
              disabled={busy || fixedCli || !supported || locked || autoDisabled}
              onClick={() => chooseTier(tier)}
            >
              <span className="agent-permission__tier-label">
                {tierLabel(t, tier)}
                {locked && <em>{copy.allLockedShort}</em>}
                {autoDisabled && <em>{copy.autoOnlyShort}</em>}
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

      {fixedCli ? (
        <p className="agent-permission__fixed-strict">{copy.fixedStrictHint}</p>
      ) : (
      <div className="agent-permission__roots">
        <div>
          <strong>{copy.readRoots}</strong>
          <p>{copy.readRootsHint}</p>
        </div>
        {(status?.readRoots ?? []).length ? (
          <ul>
            {(status?.readRoots ?? []).map((root) => (
              <li key={root}>
                <code>{root}</code>
                <button
                  type="button"
                  className="sw-secondary"
                  disabled={rootBusy}
                  onClick={() => void saveRoots((status?.readRoots ?? []).filter((item) => item !== root))}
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
      )}

      <div className="agent-permission__actions">
        <button
          type="button"
          className="sw-secondary"
          disabled={busy || fixedCli}
          onClick={() => {
            setBusy(true);
            setError(null);
            void probeAgentPermission(true, cliId)
              .then((next) => setStatus((current) => applyProbeResult(current, next)))
              .catch((reason) => setError(String(reason)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? copy.probing : copy.probe}
        </button>
        {probeView && (
          <span className="agent-permission__probe">
            {copy.probeModes(probeView.currentMode, probeView.availableModes.join(" / ") || "—")}
          </span>
        )}
      </div>

      {autoOnly && <p className="agent-permission__auto-only">⚠ {copy.autoOnlyNotice}</p>}
      <p className="agent-permission__unsupported">{fixedCli ? copy.fixedStrictHint : copy.unsupportedHint}</p>
      {error && <p className="agent-permission__error">{error}</p>}

      {audit && (
        <div className="agent-permission__audit-summary">
          <span>{copy.auditFiles(audit.files, audit.records)}</span>
          <span>{copy.auditSize(formatBytes(audit.sizeBytes))}</span>
          <span>{audit.writable ? copy.auditWritable : copy.auditUnwritable}</span>
          {!audit.writable && <span className="agent-permission__audit-hint">{copy.auditUnwritableHint}</span>}
          <span>{audit.headOk ? copy.auditHeadOk : copy.auditHeadBroken}</span>
        </div>
      )}

      <AgentAuditLog refreshKey={refreshKey} />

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
