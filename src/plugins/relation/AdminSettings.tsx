// 高级设置（管理员）面板（T-31 S7）。
//
// 未解锁前不渲染端点；口令哈希、配置文件与解锁票据都在 Rust 侧。
// 关闭本面板或 15 分钟无操作即锁定；忘记口令可删除本机 relation-config.json 重置。

import { useEffect, useRef, useState } from "react";
import { KeyRound, Lock, ShieldCheck, Wifi } from "lucide-react";
import {
  AdminGateError,
  adminLock,
  adminReset,
  adminSetEndpoint,
  adminSetPassword,
  adminStatus,
  adminTestConnection,
  adminUnlock,
  describeAdminError,
} from "./adminGate";

type Stage = "loading" | "setup" | "locked" | "unlocked" | "unavailable";

interface AdminSettingsProps {
  onClose: () => void;
}

function clock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${(safe % 60).toString().padStart(2, "0")}`;
}

export function AdminSettings({ onClose }: AdminSettingsProps) {
  const [stage, setStage] = useState<Stage>("loading");
  const [configured, setConfigured] = useState(false);
  const [lockedFor, setLockedFor] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [nextConfirm, setNextConfirm] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [endpointDraft, setEndpointDraft] = useState("");
  const [resetArmed, setResetArmed] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(0);

  const ticketRef = useRef("");
  const deadlineRef = useRef(0);

  const clearTicket = () => {
    ticketRef.current = "";
    deadlineRef.current = 0;
    setSecondsLeft(0);
  };

  const lockNow = (reason?: string) => {
    const ticket = ticketRef.current;
    clearTicket();
    setStage("locked");
    setEndpoint("");
    setEndpointDraft("");
    setResetArmed(false);
    setPassword("");
    if (reason) setNotice(reason);
    if (ticket) void adminLock(ticket);
  };

  useEffect(() => {
    let disposed = false;
    void adminStatus()
      .then((status) => {
        if (disposed) return;
        setConfigured(status.configured);
        setLockedFor(status.lockedForSeconds);
        setStage(status.configured ? "locked" : "setup");
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setStage("unavailable");
        setError(describeAdminError(reason));
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      const ticket = ticketRef.current;
      if (ticket) void adminLock(ticket);
    };
  }, []);

  useEffect(() => {
    if (lockedFor <= 0) return;
    const timer = window.setInterval(() => {
      setLockedFor((value) => Math.max(0, value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockedFor > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!deadlineRef.current) return;
    const timer = window.setInterval(() => {
      const remaining = Math.ceil((deadlineRef.current - Date.now()) / 1000);
      if (remaining <= 0) {
        lockNow("管理视图已超时锁定");
      } else {
        setSecondsLeft(remaining);
      }
    }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  const submitSetup = async () => {
    if (password.trim().length < 8 || password.length > 128) {
      setError("管理员口令需为 8–128 位字符");
      return;
    }
    if (password !== confirmPassword) {
      setError("两次输入的口令不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await adminSetPassword(null, password);
      setConfigured(true);
      setPassword("");
      setConfirmPassword("");
      setStage("locked");
      setNotice("管理员口令已设置；请用同一口令解锁管理视图");
    } catch (reason) {
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const submitUnlock = async () => {
    if (!password.trim()) {
      setError("请输入管理员口令");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const view = await adminUnlock(password);
      ticketRef.current = view.ticket;
      deadlineRef.current = Date.now() + view.expiresInSeconds * 1000;
      setSecondsLeft(view.expiresInSeconds);
      setEndpoint(view.endpoint);
      setEndpointDraft(view.endpoint);
      setConfigured(true);
      setPassword("");
      setLockedFor(0);
      setStage("unlocked");
      setNotice(`已解锁；管理视图 ${Math.round(view.expiresInSeconds / 60)} 分钟内有效`);
    } catch (reason) {
      if (reason instanceof AdminGateError && reason.retryAfterSeconds) {
        setLockedFor(reason.retryAfterSeconds);
      }
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const saveEndpoint = async () => {
    const candidate = endpointDraft.trim();
    if (!/^https:\/\//i.test(candidate) || candidate.length > 200) {
      setError("服务端端点必须使用 https://，且不超过 200 字符（本机回环明文仅限开发开关）");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const saved = await adminSetEndpoint(ticketRef.current, candidate);
      setEndpoint(saved);
      setEndpointDraft(saved);
      setNotice("服务端端点已保存到本机配置文件");
    } catch (reason) {
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const submitChangePassword = async () => {
    if (!currentPassword.trim()) {
      setError("请输入当前管理员口令");
      return;
    }
    if (nextPassword.trim().length < 8 || nextPassword.length > 128) {
      setError("新口令需为 8–128 位字符");
      return;
    }
    if (nextPassword !== nextConfirm) {
      setError("两次输入的新口令不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await adminSetPassword(currentPassword, nextPassword);
      setCurrentPassword("");
      setNextPassword("");
      setNextConfirm("");
      setNotice("管理员口令已更新");
    } catch (reason) {
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async () => {
    if (!resetArmed) {
      setResetArmed(true);
      setNotice("再次点击「确认重置」会清除管理员口令；端点保持不变");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await adminReset(ticketRef.current);
      clearTicket();
      setConfigured(false);
      setEndpoint("");
      setEndpointDraft("");
      setResetArmed(false);
      setStage("setup");
      setNotice("管理员口令已清除；请重新设置");
    } catch (reason) {
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const testConnection = async () => {
    setBusy(true);
    setError("");
    try {
      const ok = await adminTestConnection();
      setNotice(ok ? "连接正常" : "服务已响应，但状态不是 200");
    } catch (reason) {
      setError(describeAdminError(reason));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    lockNow();
    onClose();
  };

  return (
    <div className="relation__card relation__settings" data-plugin-settings="relation" data-plugin-settings-section="admin">
      <div className="relation__card-head">
        <h3>
          <KeyRound size={16} strokeWidth={2} aria-hidden="true" />
          高级设置（管理员）
        </h3>
        <button type="button" className="relation__link" onClick={close}>
          收起
        </button>
      </div>

      {stage === "loading" && <p className="relation__hint">正在读取本机管理员配置…</p>}
      {stage === "unavailable" && <p className="relation__hint">高级设置仅在桌面版可用。</p>}

      {stage === "setup" && (
        <>
          <p className="relation__hint">
            首次使用请设置管理员口令（至少 8 位）。口令只保存在本机；删除本机 relation-config.json 后重启
            Maltese 即可重置。
          </p>
          <label className="relation__field">
            <span>管理员口令</span>
            <input
              type="password"
              value={password}
              autoComplete="new-password"
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
          <label className="relation__field">
            <span>再次输入</span>
            <input
              type="password"
              value={confirmPassword}
              autoComplete="new-password"
              onChange={(event) => setConfirmPassword(event.currentTarget.value)}
            />
          </label>
          <button type="button" className="relation__primary" disabled={busy} onClick={() => void submitSetup()}>
            <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
            {busy ? "保存中…" : "设置管理员口令"}
          </button>
        </>
      )}

      {stage === "locked" && (
        <>
          {lockedFor > 0 ? (
            <p className="relation__hint">尝试次数过多，请 {clock(lockedFor)} 后重试。</p>
          ) : (
            <p className="relation__hint">
              输入管理员口令解锁。忘记口令：删除本机 relation-config.json 后重启 Maltese 即可重新设置。
            </p>
          )}
          <label className="relation__field">
            <span>管理员口令</span>
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              disabled={lockedFor > 0}
              onChange={(event) => setPassword(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submitUnlock();
              }}
            />
          </label>
          <button
            type="button"
            className="relation__primary"
            disabled={busy || lockedFor > 0}
            onClick={() => void submitUnlock()}
          >
            <Lock size={16} strokeWidth={2} aria-hidden="true" />
            {busy ? "校验中…" : "解锁"}
          </button>
          {configured && (
            <p className="relation__hint">
              本机已设置管理员口令；本面板关闭后立即锁定，解锁状态 15 分钟无操作自动失效。
            </p>
          )}
        </>
      )}

      {stage === "unlocked" && (
        <>
          <p className="relation__hint">
            管理员会话剩余 {clock(secondsLeft)}。关闭面板、点「锁定」或超时后自动隐藏端点。
          </p>
          <label className="relation__field">
            <span>服务端端点（仅管理员可见）</span>
            <input value={endpoint} readOnly spellCheck={false} placeholder="未配置（需 https://）" />
          </label>
          <div className="relation__join">
            <input
              value={endpointDraft}
              spellCheck={false}
              placeholder="https://"
              onChange={(event) => setEndpointDraft(event.currentTarget.value)}
            />
            <button type="button" disabled={busy} onClick={() => void saveEndpoint()}>
              保存端点
            </button>
          </div>
          <div className="relation__join">
            <button type="button" className="relation__link" disabled={busy} onClick={() => void testConnection()}>
              <Wifi size={14} strokeWidth={2} aria-hidden="true" />
              测试连接
            </button>
            <button type="button" className="relation__link" disabled={busy} onClick={() => lockNow("已手动锁定")}>
              <Lock size={14} strokeWidth={2} aria-hidden="true" />
              锁定
            </button>
          </div>

          <label className="relation__field">
            <span>当前口令</span>
            <input
              type="password"
              value={currentPassword}
              autoComplete="current-password"
              onChange={(event) => setCurrentPassword(event.currentTarget.value)}
            />
          </label>
          <label className="relation__field">
            <span>新口令</span>
            <input
              type="password"
              value={nextPassword}
              autoComplete="new-password"
              onChange={(event) => setNextPassword(event.currentTarget.value)}
            />
          </label>
          <label className="relation__field">
            <span>再次输入新口令</span>
            <input
              type="password"
              value={nextConfirm}
              autoComplete="new-password"
              onChange={(event) => setNextConfirm(event.currentTarget.value)}
            />
          </label>
          <button type="button" className="relation__primary" disabled={busy} onClick={() => void submitChangePassword()}>
            更新管理员口令
          </button>

          <div className="relation__join">
            <button
              type="button"
              className={`relation__danger${resetArmed ? " is-armed" : ""}`}
              disabled={busy}
              onClick={() => void resetPassword()}
            >
              {resetArmed ? "确认重置" : "重置管理员口令"}
            </button>
          </div>
          <p className="relation__hint">
            重置只清除本机管理员口令，服务端端点保持不变；也可以删除本机 relation-config.json 完全恢复初始状态。
          </p>
        </>
      )}

      {error && <p className="relation__error" role="alert">{error}</p>}
      {notice && <p className="relation__notice" role="status">{notice}</p>}
    </div>
  );
}
