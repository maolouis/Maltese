// T-70 待办双向同步与路线 A 聊天桥设置面板（挂载在设置面板「待办设置」区块内）。
//
// - 同步默认关闭；登录使用独立设备会话（`Maltese-Windows-Sync`），token 存 Windows 凭据管理器（keyring）；
// - 密码只在本组件内存活至登录请求结束，绝不写 localStorage 或 SQLite；
// - 「同步到手机」默认勾选 `todo`，直接读写服务端 mobile-manifest（`PUT /v1/sync/mobile-manifest`）；
// - 云端 `DELETE /v1/sync/data` 与 `cloud_cleared` 恢复均需用户在 UI 明确确认；
// - 所有 UI 文案走 `t.todoSync`（zh-CN / en 双语）。

import { useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "./i18n";
import {
  readPrefillAccountId,
  runTodoSyncNow,
  syncChatRelayModelConfig,
  type TodoSyncStatus,
} from "./todoSync";
import "./SyncSettings.css";

export { notifyTodoExplicitlyDeleted } from "./todoSync";

interface ChatRelayStatus {
  enabled: boolean;
  configured: boolean;
  modelName: string;
  character: string;
  inFlight: boolean;
  lastPollAtMs: number;
  lastErrorCode: string;
  consecutiveErrors: number;
}

interface AdminUnlockView {
  ticket: string;
  endpoint: string;
  expiresInSeconds: number;
}

function isBetaCleartext(url: string): boolean {
  return url.trim().replace(/\/+$/, "") === "http://119.91.31.134:8787";
}

export function SyncSettings() {
  const t = useTranslation();
  const strings = t.todoSync;
  const tauri = isTauri();

  const [status, setStatus] = useState<TodoSyncStatus | null>(null);
  const [accountId, setAccountId] = useState(() => readPrefillAccountId());
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [uiErrorCode, setUiErrorCode] = useState("");
  const [mobileTodo, setMobileTodo] = useState(true);
  const [confirmClearCloud, setConfirmClearCloud] = useState(false);

  const [showAdmin, setShowAdmin] = useState(false);
  const [adminPassword, setAdminPassword] = useState("");
  const [adminTicket, setAdminTicket] = useState("");
  const [adminEndpoint, setAdminEndpoint] = useState("");
  const [adminSaved, setAdminSaved] = useState(false);

  const [chatStatus, setChatStatus] = useState<ChatRelayStatus | null>(null);

  const extractCode = (error: unknown): string => {
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const obj = error as { code?: unknown; message?: unknown };
      if (typeof obj.code === "string") return obj.code;
      if (typeof obj.message === "string" && obj.message.length <= 64) return obj.message;
    }
    return "APP-ERROR";
  };

  const refreshStatus = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const next = await invoke<TodoSyncStatus>("todo_sync_status");
      setStatus(next);
      if (next.accountId) setAccountId((prev) => prev || next.accountId || "");
    } catch {
      // 忽略状态读取失败。
    }
    try {
      const chat = await invoke<ChatRelayStatus>("chat_relay_status");
      setChatStatus(chat);
    } catch {
      // 忽略聊天桥状态读取失败。
    }
  }, []);

  useEffect(() => {
    if (!tauri) return;
    void refreshStatus();
    const cleanups: Array<() => void> = [];
    void (async () => {
      const u1 = await listen<TodoSyncStatus>("todo-sync-changed", (event) => {
        setStatus(event.payload);
      });
      const u2 = await listen<ChatRelayStatus>("chat-relay-status", (event) => {
        setChatStatus(event.payload);
      });
      cleanups.push(u1, u2);
    })();
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [tauri, refreshStatus]);

  const handleLogin = async () => {
    if (!tauri || busy) return;
    setBusy(true);
    setUiErrorCode("");
    try {
      const next = await invoke<TodoSyncStatus>("todo_sync_login", {
        accountId: accountId.trim(),
        password,
      });
      setStatus(next);
      // 密码绝不保留在输入框状态里。
      setPassword("");
      await runTodoSyncNow().then(setStatus).catch(() => undefined);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!tauri || busy) return;
    setBusy(true);
    setUiErrorCode("");
    try {
      setStatus(await invoke<TodoSyncStatus>("todo_sync_logout"));
      setPassword("");
    } catch (err) {
      setUiErrorCode(extractCode(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSync = async (checked: boolean) => {
    if (!tauri) return;
    try {
      const next = await invoke<TodoSyncStatus>("todo_sync_set_enabled", { enabled: checked });
      setStatus(next);
      if (checked && next.loggedIn) {
        setStatus(await runTodoSyncNow());
      }
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const handleSyncNow = async () => {
    if (!tauri || busy) return;
    setBusy(true);
    setUiErrorCode("");
    try {
      setStatus(await runTodoSyncNow());
    } catch (err) {
      setUiErrorCode(extractCode(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMobileTodoToggle = async (checked: boolean) => {
    if (!tauri) return;
    const prev = mobileTodo;
    setMobileTodo(checked);
    try {
      await invoke("todo_sync_set_mobile_manifest", { todoEnabled: checked });
      setStatus(await invoke<TodoSyncStatus>("todo_sync_status"));
    } catch (err) {
      setMobileTodo(prev);
      setUiErrorCode(extractCode(err));
    }
  };

  const handleConfirmCloudClear = async () => {
    if (!tauri) return;
    try {
      setStatus(await invoke<TodoSyncStatus>("todo_sync_confirm_cloud_clear"));
      await runTodoSyncNow().then(setStatus).catch(() => undefined);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const handleClearCloudData = async () => {
    if (!tauri || busy) return;
    setBusy(true);
    try {
      setStatus(
        await invoke<TodoSyncStatus>("todo_sync_clear_cloud_data", { confirmed: true }),
      );
      setConfirmClearCloud(false);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClearQuarantine = async () => {
    if (!tauri) return;
    try {
      setStatus(await invoke<TodoSyncStatus>("todo_sync_clear_quarantine"));
      if (status?.loggedIn) setStatus(await runTodoSyncNow());
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const handleAdminUnlock = async () => {
    try {
      const view = await invoke<AdminUnlockView>("relation_admin_unlock", {
        password: adminPassword,
      });
      setAdminPassword("");
      setAdminTicket(view.ticket);
      setAdminEndpoint(view.endpoint);
      setAdminSaved(false);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const handleAdminSaveEndpoint = async () => {
    try {
      await invoke("relation_admin_set_endpoint", {
        ticket: adminTicket,
        endpoint: adminEndpoint,
      });
      setAdminSaved(true);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const handleChatToggle = async (checked: boolean) => {
    if (!tauri) return;
    try {
      if (checked) {
        await syncChatRelayModelConfig();
      }
      const next = await invoke<ChatRelayStatus>("chat_relay_set_enabled", { enabled: checked });
      setChatStatus(next);
    } catch (err) {
      setUiErrorCode(extractCode(err));
    }
  };

  const activeErrorCode = uiErrorCode || status?.lastErrorCode || "";
  const lastSyncText =
    status && status.lastSyncAtMs > 0
      ? new Date(status.lastSyncAtMs).toLocaleTimeString()
      : strings.neverSynced;

  return (
    <div className="todo-sync-settings">
      <div className="todo-sync-settings__subheader">{strings.sectionTitle}</div>
      <p className="todo-sync-settings__note">{strings.scopeNote}</p>

      {status?.enabled || status?.loggedIn ? (
        <label>
          <input
            type="checkbox"
            checked={Boolean(status?.enabled)}
            onChange={(e) => void handleToggleSync(e.currentTarget.checked)}
          />
          {strings.enableSync}
        </label>
      ) : null}

      {!status?.loggedIn ? (
        <>
          <div className="todo-sync-settings__note">
            {status?.needsLogin ? strings.statusNeedsLogin : strings.statusLoggedOut}
          </div>
          <input
            type="text"
            aria-label={strings.accountIdLabel}
            placeholder={strings.accountIdPlaceholder}
            value={accountId}
            onChange={(e) => setAccountId(e.currentTarget.value)}
          />
          <input
            type="password"
            aria-label={strings.passwordLabel}
            placeholder={strings.passwordPlaceholder}
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && accountId.trim() && password) void handleLogin();
            }}
          />
          <div className="todo-sync-settings__row">
            <button
              type="button"
              className="todo-sync-settings__primary"
              disabled={!tauri || busy || !accountId.trim() || !password}
              onClick={() => void handleLogin()}
            >
              {busy ? strings.loggingIn : strings.loginButton}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="todo-sync-settings__note">
            {status.needsLogin
              ? strings.statusNeedsLogin
              : status.syncing
                ? strings.syncing
                : strings.statusLoggedIn}
          </div>
          <div className="todo-sync-settings__note">
            {strings.lastSyncLabel}: {lastSyncText} · {strings.cursorLabel}: {status.lastSeq}
          </div>
          <label>
            <input
              type="checkbox"
              checked={Boolean(status.enabled)}
              onChange={(e) => void handleToggleSync(e.currentTarget.checked)}
            />
            {strings.enableSync}
          </label>
          <label>
            <input
              type="checkbox"
              checked={mobileTodo}
              onChange={(e) => void handleMobileTodoToggle(e.currentTarget.checked)}
            />
            {strings.mobileSyncLabel}
          </label>
          <p className="todo-sync-settings__note">{strings.mobileSyncNote}</p>

          {status.cloudClearedPaused && (
            <div>
              <div className="todo-sync-settings__subheader">{strings.cloudClearedTitle}</div>
              <p className="todo-sync-settings__warning">{strings.cloudClearedNote}</p>
              <div className="todo-sync-settings__row">
                <button
                  type="button"
                  className="todo-sync-settings__primary"
                  onClick={() => void handleConfirmCloudClear()}
                >
                  {strings.confirmResumeButton}
                </button>
              </div>
            </div>
          )}

          {status.quarantinedCount > 0 && (
            <div className="todo-sync-settings__row">
              <span className="todo-sync-settings__note">
                {strings.quarantineNote(status.quarantinedCount)}
              </span>
              <button type="button" onClick={() => void handleClearQuarantine()}>
                {strings.clearQuarantineButton}
              </button>
            </div>
          )}

          <div className="todo-sync-settings__row">
            <button
              type="button"
              className="todo-sync-settings__primary"
              disabled={busy}
              onClick={() => void handleSyncNow()}
            >
              {busy ? strings.syncing : strings.syncNow}
            </button>
            <button type="button" disabled={busy} onClick={() => void handleLogout()}>
              {strings.logoutButton}
            </button>
            <button
              type="button"
              className="todo-sync-settings__danger"
              onClick={() => setConfirmClearCloud((v) => !v)}
            >
              {strings.clearCloudButton}
            </button>
          </div>

          {confirmClearCloud && (
            <div>
              <div className="todo-sync-settings__subheader">{strings.clearCloudConfirmTitle}</div>
              <p className="todo-sync-settings__warning">{strings.clearCloudConfirmNote}</p>
              <div className="todo-sync-settings__row">
                <button
                  type="button"
                  className="todo-sync-settings__danger"
                  disabled={busy}
                  onClick={() => void handleClearCloudData()}
                >
                  {strings.clearCloudConfirmButton}
                </button>
                <button type="button" onClick={() => setConfirmClearCloud(false)}>
                  {strings.cancelButton}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {activeErrorCode && (
        <div className="todo-sync-settings__code">{strings.errorPrefix(activeErrorCode)}</div>
      )}

      <label style={{ fontSize: "11px", opacity: 0.85 }}>
        <input
          type="checkbox"
          checked={showAdmin}
          onChange={(e) => setShowAdmin(e.currentTarget.checked)}
        />
        {strings.adminTitle}
      </label>
      {showAdmin && (
        <div className="todo-sync-settings__row" style={{ flexDirection: "column", alignItems: "stretch" }}>
          <p className="todo-sync-settings__note">{strings.adminNote}</p>
          {!adminTicket ? (
            <div className="todo-sync-settings__row">
              <input
                type="password"
                placeholder={strings.adminPasswordLabel}
                value={adminPassword}
                onChange={(e) => setAdminPassword(e.currentTarget.value)}
              />
              <button type="button" disabled={!adminPassword} onClick={() => void handleAdminUnlock()}>
                {strings.adminUnlockButton}
              </button>
            </div>
          ) : (
            <>
              <label style={{ fontSize: "11px" }}>{strings.adminEndpointLabel}</label>
              <div className="todo-sync-settings__row">
                <input
                  type="text"
                  value={adminEndpoint}
                  onChange={(e) => {
                    setAdminEndpoint(e.currentTarget.value);
                    setAdminSaved(false);
                  }}
                />
                <button
                  type="button"
                  className="todo-sync-settings__primary"
                  onClick={() => void handleAdminSaveEndpoint()}
                >
                  {strings.adminSaveEndpointButton}
                </button>
              </div>
              {isBetaCleartext(adminEndpoint) && (
                <p className="todo-sync-settings__warning">{strings.cleartextWarning}</p>
              )}
              {adminSaved && <p className="todo-sync-settings__note">{strings.adminSaved}</p>}
            </>
          )}
        </div>
      )}

      <div className="todo-sync-settings__subheader">{strings.chatTitle}</div>
      <p className="todo-sync-settings__note">{strings.chatNote}</p>
      <label>
        <input
          type="checkbox"
          checked={Boolean(chatStatus?.enabled)}
          onChange={(e) => void handleChatToggle(e.currentTarget.checked)}
        />
        {strings.chatEnable}
      </label>
      {chatStatus?.modelName && (
        <p className="todo-sync-settings__note">{strings.chatModelInfo(chatStatus.modelName)}</p>
      )}
      {chatStatus?.lastErrorCode && (
        <div className="todo-sync-settings__code">
          {strings.errorPrefix(chatStatus.lastErrorCode)}
        </div>
      )}
    </div>
  );
}
