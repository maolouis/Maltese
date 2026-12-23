// T-43：豆包 CLI 的安装 / 登录 / 状态引导（设置页与聊天错误区复用同一套动作）。
//
// D4：安装按钮只打开官方 npm 页面 + 复制固定命令，绝不自动执行 npm / shell 脚本。
// D5：登录按钮只调用 Rust `doubao_cli_login`（固定 `doubao login` 新控制台），
//     等扫码由 `doubaoCliStatus` 每 2 秒串行轮询，最长 180 秒；成功自动刷新。
// 安全：只展示 installed / version / path / loggedIn，不展示 auth status 原文与任何凭据。

import { isMac } from "./platformCapabilities.ts";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, ClipboardCopy, Download, LoaderCircle, LogIn, RefreshCw } from "lucide-react";
import { useTranslation } from "./i18n";
import {
  DOUBAO_FIX_COMMAND,
  DOUBAO_INSTALL_COMMAND,
  DOUBAO_MANUAL_URL,
  DOUBAO_NPM_URL,
  cancelDoubaoLogin,
  doubaoAuthState,
  refreshDoubaoCliStatus,
  startDoubaoLogin,
  useDoubaoCliStatus,
} from "./doubaoCliStatus";
import "./DoubaoCliSetup.css";

export function DoubaoCliSetup({
  onSwitchBackend,
}: {
  onSwitchBackend?: (backend: "dsh" | "local") => void;
}) {
  const t = useTranslation();
  const status = useDoubaoCliStatus();
  const [copied, setCopied] = useState(false);
  const [fixCopied, setFixCopied] = useState(false);
  const [actionError, setActionError] = useState("");
  const [waitSeconds, setWaitSeconds] = useState(0);
  const loginTokenRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const fixCopiedTimerRef = useRef<number | null>(null);
  const autoCheckedRef = useRef(false);

  // 挂载时若还没有任何探测结果，补一次（60 秒缓存，不会重复跑 CLI）。
  // autoCheckedRef 防止探测失败后因状态未变化而无限重试。
  useEffect(() => {
    if (autoCheckedRef.current || status.info || status.loading) return;
    autoCheckedRef.current = true;
    void refreshDoubaoCliStatus(false);
  }, [status.info, status.loading]);

  // 等待扫码的秒数显示；组件卸载时清理本地计时器。
  useEffect(() => {
    if (status.login.phase !== "waiting" || status.login.startedAt === null) {
      setWaitSeconds(0);
      return;
    }
    const tick = () => {
      const startedAt = status.login.startedAt ?? Date.now();
      setWaitSeconds(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [status.login.phase, status.login.startedAt]);

  // 只取消自己发起的那一次轮询（另一窗口/另一组件仍在等待时不打扰）。
  useEffect(
    () => () => {
      if (loginTokenRef.current !== null) cancelDoubaoLogin(loginTokenRef.current);
    },
    [],
  );

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (fixCopiedTimerRef.current !== null) window.clearTimeout(fixCopiedTimerRef.current);
    },
    [],
  );

  const openNpm = async () => {
    setActionError("");
    try {
      await openUrl(DOUBAO_NPM_URL);
    } catch {
      setActionError(t.chat.doubaoCliOpenFailed);
    }
  };

  const copyCommand = async () => {
    setActionError("");
    try {
      await navigator.clipboard.writeText(DOUBAO_INSTALL_COMMAND);
    } catch {
      try {
        await invoke("set_clipboard_text", { text: DOUBAO_INSTALL_COMMAND });
      } catch {
        setActionError(t.chat.doubaoCliCopyFailed);
        return;
      }
    }
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 2_000);
  };

  const copyFixCommand = async () => {
    setActionError("");
    const command = info?.fixCommand || DOUBAO_FIX_COMMAND;
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      try {
        await invoke("set_clipboard_text", { text: command });
      } catch {
        setActionError(t.chat.doubaoCliCopyFailed);
        return;
      }
    }
    setFixCopied(true);
    if (fixCopiedTimerRef.current !== null) window.clearTimeout(fixCopiedTimerRef.current);
    fixCopiedTimerRef.current = window.setTimeout(() => {
      fixCopiedTimerRef.current = null;
      setFixCopied(false);
    }, 2_000);
  };

  const openManual = async () => {
    setActionError("");
    try {
      await openUrl(DOUBAO_MANUAL_URL);
    } catch {
      setActionError(t.chat.doubaoCliManualOpenFailed);
    }
  };

  const login = async () => {
    setActionError("");
    try {
      const result = await startDoubaoLogin();
      loginTokenRef.current = result.token;
    } catch (error) {
      setActionError(String(error));
    }
  };

  const reopenLogin = async () => {
    if (loginTokenRef.current !== null) cancelDoubaoLogin(loginTokenRef.current);
    loginTokenRef.current = null;
    await login();
  };

  const recheck = () => {
    setActionError("");
    void refreshDoubaoCliStatus(true);
  };

  const info = status.info;
  const waiting = status.login.phase === "waiting";
  const succeeded = status.login.phase === "success";
  const timedOut = status.login.phase === "timeout";
  const authState = doubaoAuthState(info);
  const badgeText = !info
    ? status.loading
      ? t.chat.doubaoCliChecking
      : ""
    : info.installed === false
      ? t.chat.doubaoCliNotInstalled
      : authState === "loggedIn"
        ? t.chat.doubaoCliLoggedIn
        : authState === "loginRequired"
          ? t.chat.doubaoCliNeverLoggedIn
          : authState === "enterpriseRequired"
            ? t.chat.doubaoCliEnterpriseBadge
            : authState === "authUnavailable"
              ? t.chat.doubaoCliStorageBadge
              : t.chat.doubaoCliUnknownShort;
  // 路径默认只留在 title；只有出错/未知/存储故障时才展开，减少常驻小字。
  const showPath =
    Boolean(info?.path) &&
    (authState === "unknown" || authState === "authUnavailable" || Boolean(status.error));

  return (
    <section className="doubaoCliSetup">
      <div className="doubaoCliSetup__status">
        {badgeText && (
          <span
            className={`doubaoCliSetup__badge${
              info?.installed && authState === "loggedIn"
                ? " is-ok"
                : info?.installed && authState !== "unknown"
                  ? " is-warn"
                  : ""
            }`}
          >
            {info?.installed && authState === "loggedIn" && <Check size={11} aria-hidden="true" />}
            {status.loading && <LoaderCircle size={11} className="doubaoCliSetup__spin" aria-hidden="true" />}
            {badgeText}
          </span>
        )}
        {info?.installed && info.version && (
          <span className="doubaoCliSetup__version">v{info.version}</span>
        )}
      </div>

      {showPath && (
        <p className="doubaoCliSetup__path" title={info?.path ?? ""}>
          {t.chat.modelDoubaoPath}：{info?.path}
        </p>
      )}
      {status.error && (
        <p className="doubaoCliSetup__error" role="alert">
          {t.chat.doubaoCliUnknown}：{status.error}
        </p>
      )}
      {actionError && (
        <p className="doubaoCliSetup__error" role="alert">
          {actionError}
        </p>
      )}

      <div className="doubaoCliSetup__actions">
        {info?.installed === false && (
          <>
            <button type="button" className="is-primary" onClick={() => void openNpm()}>
              <Download size={12} strokeWidth={2} aria-hidden="true" />
              {t.chat.doubaoCliInstall}
            </button>
            <button type="button" onClick={() => void copyCommand()}>
              <ClipboardCopy size={12} strokeWidth={2} aria-hidden="true" />
              {copied ? t.chat.doubaoCliCopied : t.chat.doubaoCliCopyCommand}
            </button>
          </>
        )}
        {info?.installed && authState === "loginRequired" && !waiting && (
          <button type="button" className="is-primary" onClick={() => void login()}>
            <LogIn size={12} strokeWidth={2} aria-hidden="true" />
            {t.chat.doubaoCliLogin}
          </button>
        )}
        {!isMac && info?.installed && authState === "authUnavailable" && (
          <button type="button" className="is-primary" onClick={() => void copyFixCommand()}>
            <ClipboardCopy size={12} strokeWidth={2} aria-hidden="true" />
            {fixCopied ? t.chat.doubaoCliFixCopied : t.chat.doubaoCliCopyFix}
          </button>
        )}
        {waiting && (
          <>
            <button type="button" className="is-primary" disabled>
              <LoaderCircle size={12} className="doubaoCliSetup__spin" aria-hidden="true" />
              {t.chat.doubaoCliLoginWaiting(waitSeconds)}
            </button>
            <button type="button" onClick={() => void reopenLogin()}>
              <LogIn size={12} strokeWidth={2} aria-hidden="true" />
              {t.chat.doubaoCliLogin}
            </button>
          </>
        )}
        <button type="button" onClick={recheck} disabled={status.loading}>
          {status.loading ? (
            <LoaderCircle size={12} className="doubaoCliSetup__spin" aria-hidden="true" />
          ) : (
            <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
          )}
          {t.chat.doubaoCliRecheck}
        </button>
      </div>

      {info?.installed === false && (
        <p className="doubaoCliSetup__hint">{t.chat.doubaoCliInstallHint}</p>
      )}
      {info?.installed && authState === "enterpriseRequired" && (
        <p className="doubaoCliSetup__hint">{t.chat.doubaoCliEnterpriseHint}</p>
      )}
      {info?.installed && authState === "authUnavailable" && (
        <p className="doubaoCliSetup__hint">{t.chat.doubaoCliStorageHint}</p>
      )}
      {succeeded && (
        <p className="doubaoCliSetup__ok">
          <Check size={12} aria-hidden="true" />
          {t.chat.doubaoCliLoginDone}
        </p>
      )}
      {timedOut && <p className="doubaoCliSetup__error">{t.chat.doubaoCliLoginTimeout}</p>}
      {status.login.phase === "error" && status.login.message && (
        <p className="doubaoCliSetup__error">{status.login.message}</p>
      )}

      {onSwitchBackend && (
        <p className="doubaoCliSetup__switch">
          <span>{authState === "enterpriseRequired" ? t.chat.doubaoCliSwitchMain : t.chat.doubaoCliSwitchHint}</span>
          <button
            type="button"
            className={authState === "enterpriseRequired" ? "is-primary" : undefined}
            onClick={() => onSwitchBackend("dsh")}
          >
            {t.chat.doubaoCliSwitchDsh}
          </button>
          <button
            type="button"
            className={authState === "enterpriseRequired" ? "is-primary" : undefined}
            onClick={() => onSwitchBackend("local")}
          >
            {t.chat.doubaoCliSwitchLocal}
          </button>
          {authState === "enterpriseRequired" && (
            <button type="button" className="is-secondary" onClick={() => void openManual()}>
              {t.chat.doubaoCliEnterpriseSwitchAccount}
            </button>
          )}
        </p>
      )}
    </section>
  );
}
