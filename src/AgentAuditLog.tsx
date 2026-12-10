// T-46：审计日志查看 / 完整性校验 / 导出 / 二次确认清空。
//
// 只展示 Rust 已经脱敏后的记录；这里不会重新拼接完整路径，也不会读取
// prompt 或文件内容（这些字段后端根本不落盘）。

import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "./i18n";
import {
  clearAgentAudit,
  exportAgentAudit,
  formatBytes,
  loadAgentAuditStatus,
  queryAgentAudit,
  verifyAgentAudit,
  type AgentAuditRecord,
  type AgentAuditStatus,
  type AgentAuditVerify,
  type AgentTier,
} from "./agentPermission";
import "./AgentAuditLog.css";

export function AgentAuditLog({ refreshKey = 0 }: { refreshKey?: number }) {
  const t = useTranslation();
  const copy = t.agentPermission;
  const [status, setStatus] = useState<AgentAuditStatus | null>(null);
  const [records, setRecords] = useState<AgentAuditRecord[]>([]);
  const [verify, setVerify] = useState<AgentAuditVerify | null>(null);
  const [tier, setTier] = useState<AgentTier | "">("");
  const [decision, setDecision] = useState("");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const [clearArmed, setClearArmed] = useState(false);

  const load = useCallback(() => {
    // 状态计数与列表必须同一次 Promise.all 后一起 setState，避免顶部数字短暂滞后。
    void Promise.all([
      loadAgentAuditStatus(),
      queryAgentAudit({ limit: 100, tier, decision, date }),
    ])
      .then(([nextStatus, nextRecords]) => {
        setStatus(nextStatus);
        setRecords(nextRecords);
      })
      .catch((reason) => setError(String(reason)));
  }, [tier, decision, date]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const runVerify = () => {
    setBusy(true);
    setError(null);
    void verifyAgentAudit()
      .then(setVerify)
      .catch((reason) => setError(String(reason)))
      .finally(() => setBusy(false));
  };

  const runExport = () => {
    setBusy(true);
    setError(null);
    setExported(null);
    void exportAgentAudit()
      .then(setExported)
      .catch((reason) => setError(String(reason)))
      .finally(() => setBusy(false));
  };

  const runClear = () => {
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setBusy(true);
    setError(null);
    void clearAgentAudit()
      .then(() => {
        setClearArmed(false);
        setVerify(null);
        setExported(null);
        load();
      })
      .catch((reason) => setError(String(reason)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="agent-audit">
      <div className="agent-audit__head">
        <div>
          <strong>{copy.auditTitle}</strong>
          <p>{copy.auditHint}</p>
        </div>
        <div className="agent-audit__head-actions">
          <button type="button" className="sw-secondary" disabled={busy} onClick={load}>
            {copy.auditRefresh}
          </button>
          <button type="button" className="sw-secondary" disabled={busy} onClick={runVerify}>
            {copy.auditVerify}
          </button>
        </div>
      </div>

      {status && (
        <div className="agent-audit__status">
          <span>{copy.auditFiles(status.files, status.records)}</span>
          <span>{copy.auditSize(formatBytes(status.sizeBytes))}</span>
          <span>{status.writable ? copy.auditWritable : copy.auditUnwritable}</span>
          <span className={status.headOk ? "is-ok" : "is-bad"}>
            {status.headOk ? copy.auditHeadOk : copy.auditHeadBroken}
          </span>
        </div>
      )}

      {verify && (
        <p className={`agent-audit__verify${verify.ok ? " is-ok" : " is-bad"}`}>
          {verify.ok
            ? copy.auditVerified(verify.files, verify.records)
            : `${copy.auditBroken}${verify.brokenAt ? ` @ ${verify.brokenAt}` : ""} — ${verify.detail}`}
        </p>
      )}

      <div className="agent-audit__filters">
        <label>
          <span>{copy.auditFilterTier}</span>
          <select className="sw-input" value={tier} onChange={(event) => setTier(event.currentTarget.value as AgentTier | "")}>
            <option value="">{copy.auditAll}</option>
            <option value="strict">{copy.tierStrict}</option>
            <option value="read_only">{copy.tierReadOnly}</option>
            <option value="read_write">{copy.tierReadWrite}</option>
            <option value="all">{copy.tierAll}</option>
          </select>
        </label>
        <label>
          <span>{copy.auditFilterDecision}</span>
          <select className="sw-input" value={decision} onChange={(event) => setDecision(event.currentTarget.value)}>
            <option value="">{copy.auditAll}</option>
            <option value="allow">{copy.auditAllow}</option>
            <option value="deny">{copy.auditDeny}</option>
            <option value="late_violation">{copy.auditLateViolation}</option>
          </select>
        </label>
        <label>
          <span>{copy.auditFilterDate}</span>
          <input
            className="sw-input"
            type="date"
            value={date}
            onChange={(event) => setDate(event.currentTarget.value)}
          />
        </label>
      </div>

      {error && <p className="agent-audit__error">{error}</p>}
      {exported && <p className="agent-audit__ok">{copy.auditExported(exported)}</p>}

      <div className="agent-audit__table-wrap">
        <table className="agent-audit__table">
          <thead>
            <tr>
              <th>{copy.auditTime}</th>
              <th>{copy.auditTier}</th>
              <th>{copy.auditTool}</th>
              <th>{copy.auditDecision}</th>
              <th>{copy.auditResult}</th>
            </tr>
          </thead>
          <tbody>
            {records.length === 0 && (
              <tr>
                <td colSpan={5} className="agent-audit__empty">
                  {copy.auditEmpty}
                </td>
              </tr>
            )}
            {records.map((record) => (
              <tr key={record.id}>
                <td className="agent-audit__time">{record.ts.replace("T", " ").slice(0, 19)}</td>
                <td>{record.tier}</td>
                <td>
                  <span className="agent-audit__tool">{record.tool_name ?? record.event}</span>
                  {record.kind && <small>{record.kind}</small>}
                  {record.locations?.length ? <code>{record.locations.join(" · ")}</code> : null}
                </td>
                <td>
                  <span className={`agent-audit__decision agent-audit__decision--${record.decision ?? "unknown"}`}>
                    {record.decision ?? record.event}
                  </span>
                  {record.reason_code && <small>{record.reason_code}</small>}
                </td>
                <td>{record.result ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="agent-audit__actions">
        <button type="button" className="sw-secondary" disabled={busy} onClick={runExport}>
          {copy.auditExport}
        </button>
        <button
          type="button"
          className={`agent-audit__clear${clearArmed ? " is-armed" : ""}`}
          disabled={busy}
          onClick={runClear}
          onBlur={() => setClearArmed(false)}
        >
          {clearArmed ? copy.auditClearConfirm : copy.auditClear}
        </button>
        {clearArmed && <span className="agent-audit__clear-hint">{copy.auditClearHint}</span>}
      </div>
    </div>
  );
}
