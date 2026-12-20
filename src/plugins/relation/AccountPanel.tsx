// 账号面板（T-56）：独立注册 / 密码登录 / 恢复码找回 / 旧账号接入 v2 凭证。
//
// 边界：
// - 恢复码只由服务端生成并在这一次显示；本机不保存、不重算、不回写；
// - 密码只在内存里暂存，提交后立刻清空，不写 localStorage；
// - 所有错误都经过 describeError，绝不回显端点、IP 或服务端原文。

import { useEffect, useRef, useState, type ReactNode } from "react";
import { KeyRound, LogIn, ShieldAlert, ShieldCheck, UserPlus } from "lucide-react";
import { useTranslation } from "../../i18n";
import { watchRecoveryVisibility } from "./recoveryVisibility";
import {
  RelationApi,
  describeError,
  formatRecoveryCode,
  normalizeRecoveryCode,
  type RelationSession,
} from "./api";

export type AccountMode = "register" | "login" | "recover" | "attach";

interface AccountPanelProps {
  api: RelationApi;
  /** 已登录时才允许「旧账号接入」。 */
  hasSession: boolean;
  initialMode?: AccountMode;
  onSession: (session: RelationSession, recoveryCode: string | null, epoch: number) => void;
  requestEpoch: () => number;
  onClose?: () => void;
}

interface SessionResult {
  session: RelationSession;
  recoveryCode: string | null;
}

export function AccountPanel({ api, hasSession, initialMode, onSession, onClose, requestEpoch }: AccountPanelProps) {
  const t = useTranslation().relation;
  const recoveryInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const clear = () => {
      if (recoveryInput.current) recoveryInput.current.value = "";
      setRecoveryCode("");
    };
    const stop = watchRecoveryVisibility(window, document, clear);
    return () => {
      mounted.current = false;
      if (recoveryInput.current) recoveryInput.current.value = "";
      stop();
    };
  }, []);
  const [mode, setMode] = useState<AccountMode>(initialMode ?? "register");
  const [displayName, setDisplayName] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const resetSecrets = () => {
    setPassword("");
    setRecoveryCode("");
    setCurrentPassword("");
  };

  const switchMode = (next: AccountMode) => {
    setMode(next);
    setError("");
    resetSecrets();
  };

  const validate = (): string | null => {
    if (mode === "register" && !displayName.trim()) return t.needDisplayName;
    if (!deviceName.trim()) return t.needDeviceName;
    if ((mode === "login" || mode === "recover") && !/^[0-9a-f-]{36}$/i.test(accountId.trim())) {
      return t.needAccountId;
    }
    if (password.length < 12) return t.passwordTooShort;
    if (mode === "recover" && !/^[0-9a-f]{64}$/i.test(normalizeRecoveryCode(recoveryCode))) {
      return t.needRecovery;
    }
    return null;
  };

  const submit = async () => {
    const problem = validate();
    if (problem) {
      resetSecrets();
      setError(problem);
      return;
    }
    const epoch = requestEpoch();
    setBusy(true);
    setError("");
    try {
      let result: SessionResult;
      if (mode === "register") {
        const created = await api.register({
          display_name: displayName.trim(),
          device_name: deviceName.trim(),
          password,
        });
        const { recovery_code, ...session } = created;
        result = { session, recoveryCode: recovery_code };
      } else if (mode === "login") {
        const session = await api.login({
          account_id: accountId.trim(),
          device_name: deviceName.trim(),
          password,
        });
        result = { session, recoveryCode: null };
      } else if (mode === "recover") {
        const recovered = await api.recover({
          account_id: accountId.trim(),
          device_name: deviceName.trim(),
          password,
          recovery_code: normalizeRecoveryCode(recoveryCode),
        });
        const { recovery_code, ...session } = recovered;
        result = { session, recoveryCode: recovery_code };
      } else {
        const attached = await api.attachLegacy({
          password,
          ...(currentPassword ? { current_password: currentPassword } : {}),
        });
        if (!api.session) throw new Error("missing session");
        result = { session: api.session, recoveryCode: attached.recovery_code };
      }
      resetSecrets();
      if (mounted.current) onSession(result.session, result.recoveryCode, epoch);
    } catch (reason) {
      resetSecrets();
      setError(describeError(reason, t.errors));
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ key: AccountMode; label: string; icon: ReactNode }> = [
    { key: "register", label: t.tabRegister, icon: <UserPlus size={15} strokeWidth={2} aria-hidden="true" /> },
    { key: "login", label: t.tabLogin, icon: <LogIn size={15} strokeWidth={2} aria-hidden="true" /> },
    { key: "recover", label: t.tabRecover, icon: <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" /> },
  ];
  if (hasSession) {
    tabs.push({ key: "attach", label: t.tabAttach, icon: <KeyRound size={15} strokeWidth={2} aria-hidden="true" /> });
  }

  const actionLabel =
    mode === "register"
      ? t.register
      : mode === "login"
        ? t.login
        : mode === "recover"
          ? t.recover
          : t.attach;

  return (
    <div className="relation__card relation__account">
      <div className="relation__tabs" role="tablist" aria-label={t.title}>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={mode === tab.key}
            className={mode === tab.key ? "relation__tab is-active" : "relation__tab"}
            onClick={() => switchMode(tab.key)}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      <p className="relation__hint">{mode === "attach" ? t.attachLead : t.lead}</p>

      {mode === "register" && (
        <label className="relation__field">
          <span>{t.displayName}</span>
          <input
            value={displayName}
            maxLength={24}
            placeholder={t.displayNameHint}
            onChange={(event) => setDisplayName(event.currentTarget.value)}
          />
        </label>
      )}

      {(mode === "login" || mode === "recover") && (
        <label className="relation__field">
          <span>{t.accountId}</span>
          <input
            value={accountId}
            spellCheck={false}
            placeholder={t.accountIdHint}
            onChange={(event) => setAccountId(event.currentTarget.value)}
          />
        </label>
      )}

      <label className="relation__field">
        <span>{t.deviceName}</span>
        <input
          value={deviceName}
          maxLength={32}
          placeholder={t.deviceNameHint}
          onChange={(event) => setDeviceName(event.currentTarget.value)}
        />
      </label>

      {mode === "attach" && (
        <label className="relation__field">
          <span>{t.currentPassword}</span>
          <input
            type="password"
            value={currentPassword}
            autoComplete="current-password"
            placeholder={t.currentPasswordHint}
            onChange={(event) => setCurrentPassword(event.currentTarget.value)}
          />
        </label>
      )}

      <label className="relation__field">
        <span>{t.password}</span>
        <input
          type="password"
          value={password}
          autoComplete={mode === "login" ? "current-password" : "new-password"}
          placeholder={t.passwordHint}
          onChange={(event) => setPassword(event.currentTarget.value)}
        />
      </label>

      {mode === "recover" && (
        <label className="relation__field">
          <span>{t.recoveryCode}</span>
          <input
            ref={recoveryInput}
            value={recoveryCode}
            spellCheck={false}
            placeholder={t.recoveryCodeHint}
            onChange={(event) => setRecoveryCode(event.currentTarget.value)}
          />
        </label>
      )}

      <div className="relation__join">
        <button type="button" className="relation__primary" disabled={busy} onClick={() => void submit()}>
          {busy ? t.working : actionLabel}
        </button>
        {onClose && (
          <button type="button" className="relation__link" onClick={onClose}>
            {t.close}
          </button>
        )}
      </div>

      {error && <p className="relation__error" role="alert">{error}</p>}
    </div>
  );
}

interface RecoveryCardProps {
  code: string;
  onAcknowledge: () => void;
}

/** 恢复码只显示一次：确认后从内存清掉。 */
export function RecoveryCard({ code, onAcknowledge }: RecoveryCardProps) {
  const t = useTranslation().relation;
  const [acked, setAcked] = useState(false);
  return (
    <div className="relation__card relation__recovery">
      <span className="relation__recovery-badge">
        <ShieldAlert size={16} strokeWidth={2} aria-hidden="true" />
        {t.recoveryBadge}
      </span>
      <h3>{t.recoveryTitle}</h3>
      <p className="relation__recovery-code">{formatRecoveryCode(code)}</p>
      <p className="relation__hint">{t.recoveryLead}</p>
      <label className="relation__check">
        <input type="checkbox" checked={acked} onChange={(event) => setAcked(event.currentTarget.checked)} />
        {t.recoveryAck}
      </label>
      <button type="button" className="relation__primary" disabled={!acked} onClick={onAcknowledge}>
        {t.recoveryEnter}
      </button>
    </div>
  );
}
