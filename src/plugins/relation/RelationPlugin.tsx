// 「关系」插件：账号（v2 独立注册/登录/找回/旧账号接入）、双向配对、对方状态卡、P2P / Workers 中转。
//
// 边界：只做账号/关系与状态；没有聊天、没有桌面常驻窗口、不展示聊天正文。
// 配对只有「两端各自 claim 对方的码 + 两端各自 confirm」一条路径，UI 不做乐观绑定。
import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { LogOut, RefreshCw, ShieldAlert, ShieldCheck, Unlink, UserPlus, UserX } from "lucide-react";
import {
  RelationApi,
  clearSession,
  describeError,
  loadBaseUrl,
  loadSession,
  saveSession,
  type PeerPresence,
  type RelationSession,
  type RelationSummary,
} from "./api";
import { AccountPanel, RecoveryCard } from "./AccountPanel";
import { PairingPanel } from "./PairingPanel";
import { AdminSettings } from "./AdminSettings";
import { PresenceTracker, readLocalPresence, type LocalPresence } from "./presence";
import { PeerRtcClient, type PresenceSignal, type TransportState } from "./rtc";
import { PeerStatusCard } from "./PeerStatusCard";
import { IpDisclosure } from "./IpDisclosure";
import { RemindersPanel } from "./RemindersPanel";
import { SoccerSync } from "./soccerSync";
import { clearReminderData, pauseReminders } from "./reminderRuntime";
import { consumePluginSettingsRequest, usePluginSettingsRequest } from "../pluginSettingsRequest";
import { useTranslation } from "../../i18n";
import "./RelationPlugin.css";

const RECOVERY_PENDING_KEY = "maltese-relation:pending-recovery";
const RECOVERY_ACK_KEY = "maltese-relation:recovery-acked";
const RELAY_ONLY_KEY = "maltese-relation:relay-only";
const IP_ACK_KEY = "maltese-relation:ip-disclosure-acked";

// Tauri 正式包返回哨兵 "tauri"，真实端点只在 Rust 侧；浏览器预览才会用到预览地址。
const RELATION_BASE = loadBaseUrl();

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    if (value) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // 忽略。
  }
}

function pendingRecoveryFromStorage(): string | null {
  try {
    return window.sessionStorage.getItem(RECOVERY_PENDING_KEY);
  } catch {
    return null;
  }
}

function rememberPendingRecovery(code: string | null): void {
  try {
    if (code) window.sessionStorage.setItem(RECOVERY_PENDING_KEY, code);
    else window.sessionStorage.removeItem(RECOVERY_PENDING_KEY);
  } catch {
    // 忽略。
  }
}

function recoveryAcked(): boolean {
  try {
    return window.localStorage.getItem(RECOVERY_ACK_KEY) === "1";
  } catch {
    return false;
  }
}

function markRecoveryAcked(): void {
  try {
    window.localStorage.setItem(RECOVERY_ACK_KEY, "1");
  } catch {
    // 忽略。
  }
}

function resetRecoveryAck(): void {
  try {
    window.localStorage.removeItem(RECOVERY_ACK_KEY);
  } catch {
    // 忽略。
  }
}

async function copyText(text: string): Promise<string> {
  try {
    if (isTauri()) {
      await invoke("set_clipboard_text", { text });
      return "已复制";
    }
    await navigator.clipboard.writeText(text);
    return "已复制";
  } catch {
    return "复制失败，请手动抄写";
  }
}

export function RelationPlugin() {
  const t = useTranslation().relation;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [session, setSession] = useState<RelationSession | null>(loadSession);
  const [relations, setRelations] = useState<RelationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pendingRecovery, setPendingRecovery] = useState<string | null>(pendingRecoveryFromStorage);
  const [acked, setAcked] = useState(recoveryAcked);
  const [accountOpen, setAccountOpen] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [armed, setArmed] = useState("");
  const [peer, setPeer] = useState<PeerPresence | null>(null);
  const [transport, setTransport] = useState<TransportState>("idle");
  const [relayOnly, setRelayOnly] = useState(() => readFlag(RELAY_ONLY_KEY));
  const [ipAcked, setIpAcked] = useState(() => readFlag(IP_ACK_KEY));
  const [ipOpen, setIpOpen] = useState(false);
  const trackerRef = useRef<PresenceTracker | null>(null);
  const rtcRef = useRef<PeerRtcClient | null>(null);
  const adminEntryRef = useRef<HTMLButtonElement | null>(null);
  const settingsRequest = usePluginSettingsRequest("relation");

  // 插件卡片/独立窗口的「设置」意图：只展开管理员入口并聚焦安全按钮。
  // 端点仍只在 AdminSettings 口令解锁后渲染；这里不读取、不展示任何服务端 URL。
  useEffect(() => {
    if (!settingsRequest) return;
    consumePluginSettingsRequest("relation", settingsRequest.nonce);
    setSettingsOpen(true);
    adminEntryRef.current?.scrollIntoView({ block: "nearest" });
    adminEntryRef.current?.focus({ preventScroll: true });
  }, [settingsRequest]);

  const api = new RelationApi(RELATION_BASE, session, (next) => {
    setSession(next);
    saveSession(next);
  });
  const activeRelation = relations.find((item) => item.status === "active") ?? null;
  const activeRelationId = activeRelation?.relation_id ?? null;

  // The scene can subscribe to this controller independently of relation UI.
  // Its lifecycle follows the authenticated, active relation page.
  useEffect(() => {
    if (!session || pendingRecovery || !activeRelationId) return;
    const target = new RelationApi(RELATION_BASE, session, (next) => {
      setSession(next);
      saveSession(next);
    });
    const sync = new SoccerSync(target, activeRelationId, () => {});
    sync.start();
    return () => sync.stop();
  }, [session?.device_token, pendingRecovery, activeRelationId]);

  const adoptSession = (next: RelationSession, recoveryCode: string | null) => {
    saveSession(next);
    setSession(next);
    setAccountOpen(false);
    setError("");
    if (recoveryCode) {
      setPendingRecovery(recoveryCode);
      rememberPendingRecovery(recoveryCode);
      setAcked(false);
      resetRecoveryAck();
      setNotice(t.recoveryTitle);
    } else {
      setNotice(t.login);
    }
  };

  const loadRelations = async (target: RelationApi, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const list = await target.list();
      setRelations(list);
      setError("");
    } catch (err) {
      setError(describeError(err, t.errors));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!session || pendingRecovery) return;
    const target = new RelationApi(RELATION_BASE, session, (next) => {
      setSession(next);
      saveSession(next);
    });
    void loadRelations(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.device_token, pendingRecovery]);

  /* ------------------------- Presence / RTC ------------------------- */
  useEffect(() => {
    if (!session || !activeRelationId) {
      trackerRef.current?.stop();
      trackerRef.current = null;
      rtcRef.current?.stop();
      rtcRef.current = null;
      setPeer(null);
      setTransport("idle");
      return;
    }

    const target = new RelationApi(RELATION_BASE, session, (next) => {
      setSession(next);
      saveSession(next);
    });
    let disposed = false;
    let activityKind = "";
    const tracker = new PresenceTracker({
      api: target,
      relationId: activeRelationId,
      getLocal: () => readLocalPresence(activityKind),
      onPeer: (next) => {
        if (!disposed) setPeer(next);
      },
      onError: (message) => {
        if (!disposed) setError(message);
      },
      onLocal: (local: LocalPresence) => {
        rtcRef.current?.sendPresence({
          online: true,
          action: local.action,
          vitals: local.vitals,
          sleep_mode: local.sleep_mode,
          ...(tracker.getStatusText() ? { status_text: tracker.getStatusText() } : {}),
        });
      },
    });
    trackerRef.current = tracker;
    tracker.start();

    const pollActivity = async () => {
      if (!isTauri()) return;
      try {
        const activity = await invoke<{ kind?: string }>("get_active_activity");
        if (!disposed && activity.kind && activity.kind !== activityKind) {
          activityKind = activity.kind;
          void tracker.tick(true);
        }
      } catch {
        // 浏览器预览或权限失败时保持 idle；不影响中转状态同步。
      }
    };
    void pollActivity();
    const activityTimer = window.setInterval(() => void pollActivity(), 5_000);

    if (!relayOnly && ipAcked) {
      const rtc = new PeerRtcClient({
        api: target,
        relationId: activeRelationId,
        selfAccountId: session.account_id,
        relayOnly: false,
        onState: (next, _reason) => {
          if (!disposed) setTransport(next);
        },
        onPeerPresence: (signal: PresenceSignal) => {
          if (disposed) return;
          setPeer((previous) => {
            if (!previous) return previous;
            const next: PeerPresence = {
              ...previous,
              online: signal.online,
              action: signal.action,
              vitals: signal.vitals,
              sleep_mode: signal.sleep_mode,
              updated_at: Math.floor(signal.ts / 1000),
            };
            if (signal.status_text) next.status_text = signal.status_text;
            else delete next.status_text;
            return next;
          });
        },
        onError: (message) => {
          if (!disposed) setError(message);
        },
      });
      rtcRef.current = rtc;
      void rtc.start();
    } else {
      setTransport("relay");
    }

    return () => {
      disposed = true;
      window.clearInterval(activityTimer);
      tracker.stop();
      trackerRef.current = null;
      rtcRef.current?.stop();
      rtcRef.current = null;
    };
    // api 对象每次 render 重建，依赖用 token/base/关系/开关而不是对象本身。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.device_token, activeRelationId, relayOnly, ipAcked]);

  useEffect(() => {
    if (activeRelationId && !ipAcked && !relayOnly) setIpOpen(true);
  }, [activeRelationId, ipAcked, relayOnly]);

  const acknowledgeRecovery = () => {
    setAcked(true);
    markRecoveryAcked();
    setPendingRecovery(null);
    rememberPendingRecovery(null);
    setNotice(t.recoveryEnter);
  };

  const unbind = async (relationId: string) => {
    if (armed !== relationId) {
      setArmed(relationId);
      return;
    }
    setBusyAction(relationId);
    setError("");
    try {
      const lastActive = relations.filter((item) => item.status === "active").length <= 1;
      await api.revoke(relationId);
      if (lastActive && session) pauseReminders(session.account_id, "relation_unbound");
      setArmed("");
      setNotice(t.relations.unbound);
      await loadRelations(api, true);
    } catch (err) {
      setError(describeError(err, t.errors));
    } finally {
      setBusyAction("");
    }
  };

  const blockPeer = async (relation: RelationSummary) => {
    const key = `block:${relation.relation_id}`;
    if (armed !== key) {
      setArmed(key);
      return;
    }
    setBusyAction(key);
    setError("");
    try {
      await api.block(relation.peer.account_id);
      if (session) pauseReminders(session.account_id, "peer_blocked");
      setArmed("");
      setNotice(t.relations.blocked);
      await loadRelations(api, true);
    } catch (err) {
      setError(describeError(err, t.errors));
    } finally {
      setBusyAction("");
    }
  };

  const reportPeer = async (relation: RelationSummary) => {
    const key = `report:${relation.relation_id}`;
    setBusyAction(key);
    setError("");
    try {
      await api.report(relation.peer.account_id, "other");
      setNotice(t.relations.reported);
    } catch (err) {
      setError(describeError(err, t.errors));
    } finally {
      setBusyAction("");
    }
  };

  const toggleRelayOnly = (value: boolean) => {
    writeFlag(RELAY_ONLY_KEY, value);
    setRelayOnly(value);
    if (value) {
      rtcRef.current?.setRelayOnly(true);
      setTransport("relay");
    } else if (!ipAcked) {
      setIpOpen(true);
    } else {
      rtcRef.current?.setRelayOnly(false);
    }
  };

  const confirmIpDisclosure = () => {
    writeFlag(IP_ACK_KEY, true);
    setIpAcked(true);
    setIpOpen(false);
    if (relayOnly) {
      writeFlag(RELAY_ONLY_KEY, false);
      setRelayOnly(false);
    }
  };

  const cancelIpDisclosure = () => {
    writeFlag(RELAY_ONLY_KEY, true);
    setRelayOnly(true);
    setIpOpen(false);
    setTransport("relay");
  };

  const logoutLocal = () => {
    trackerRef.current?.stop();
    trackerRef.current = null;
    rtcRef.current?.stop();
    rtcRef.current = null;
    if (session) clearReminderData(session.account_id);
    clearSession();
    setSession(null);
    setRelations([]);
    setPeer(null);
    setTransport("idle");
    setAccountOpen(false);
    setNotice(t.relations.logoutDone);
  };

  /* ------------------------------- 账号页 ------------------------------- */
  if (!session || pendingRecovery) {
    return (
      <section className="relation" aria-label={t.eyebrow}>
        <div className="relation__intro">
          <div className="relation__hero">
            <span className="relation__eyebrow">{t.eyebrow}</span>
            <h2 className="relation__title">{t.title}</h2>
            <p className="relation__lead">{t.lead}</p>
          </div>

          {pendingRecovery ? (
            <RecoveryCard code={pendingRecovery} onAcknowledge={acknowledgeRecovery} />
          ) : (
            <AccountPanel api={api} hasSession={false} onSession={adoptSession} />
          )}
        </div>
        {error && <p className="relation__error" role="alert">{error}</p>}
        {notice && <p className="relation__notice" role="status">{notice}</p>}
      </section>
    );
  }

  /* ------------------------------- 关系面板 ------------------------------ */
  const activeRelations = relations.filter((item) => item.status === "active");

  const statusLabel = (status: RelationSummary["status"]): string => {
    if (status === "active") return t.relations.statusActive;
    if (status === "revoked") return t.relations.statusRevoked;
    if (status === "blocked") return t.relations.statusBlocked;
    return t.relations.statusPending;
  };

  return (
    <section className="relation" aria-label={t.eyebrow}>
      <header className="relation__head">
        <div>
          <span className="relation__eyebrow">{t.eyebrow}</span>
          <h2 className="relation__title relation__title--small">{session.display_name}</h2>
          <span className="relation__account">{session.account_id.slice(0, 8)}…</span>
        </div>
        <div className="relation__head-actions">
          <button type="button" onClick={() => void loadRelations(api)} disabled={loading}>
            <RefreshCw size={15} strokeWidth={2} aria-hidden="true" />
            {loading ? t.relations.refreshing : t.relations.refresh}
          </button>
          <button ref={adminEntryRef} type="button" onClick={() => setSettingsOpen((value) => !value)}>
            {t.advanced}
          </button>
        </div>
      </header>

      {!acked && (
        <p className="relation__warn" role="status">
          <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
          {t.recoveryWarn}
        </p>
      )}

      {settingsOpen && <AdminSettings onClose={() => setSettingsOpen(false)} />}

      {activeRelation && (
        <PeerStatusCard
          peer={peer}
          transport={transport}
          relayOnly={relayOnly}
          onToggleRelayOnly={toggleRelayOnly}
          onRefresh={() => void trackerRef.current?.refreshPeer()}
        />
      )}

      <RemindersPanel api={api} accountId={session.account_id} />

      <div className="relation__grid">
        <div className="relation__card">
          <div className="relation__card-head">
            <h3>{t.relations.title}</h3>
            <span className="relation__count">{activeRelations.length}</span>
          </div>
          {relations.length === 0 ? (
            <p className="relation__empty">{t.relations.empty}</p>
          ) : (
            <ul className="relation__list">
              {relations.map((item) => {
                const unbindKey = item.relation_id;
                const blockKey = `block:${item.relation_id}`;
                return (
                  <li key={item.relation_id} className={`relation__row${item.status === "revoked" ? " is-revoked" : ""}`}>
                    <span className="relation__avatar" aria-hidden="true">
                      {(item.peer.display_name || "?").slice(0, 1)}
                    </span>
                    <div className="relation__peer">
                      <strong>{item.peer.display_name}</strong>
                      <span className={`relation__status relation__status--${item.status}`}>
                        {statusLabel(item.status)}
                      </span>
                    </div>
                    <div className="relation__row-actions">
                      {item.status === "active" && (
                        <>
                          <button
                            type="button"
                            className={`relation__danger${armed === unbindKey ? " is-armed" : ""}`}
                            disabled={busyAction === unbindKey}
                            onClick={() => void unbind(item.relation_id)}
                          >
                            <Unlink size={14} strokeWidth={2} aria-hidden="true" />
                            {armed === unbindKey ? t.relations.unbindArmed : t.relations.unbind}
                          </button>
                          <button
                            type="button"
                            className={`relation__danger${armed === blockKey ? " is-armed" : ""}`}
                            disabled={busyAction === blockKey}
                            onClick={() => void blockPeer(item)}
                          >
                            <UserX size={14} strokeWidth={2} aria-hidden="true" />
                            {armed === blockKey ? t.relations.blockArmed : t.relations.block}
                          </button>
                          <button
                            type="button"
                            className="relation__link"
                            disabled={busyAction === `report:${item.relation_id}`}
                            onClick={() => void reportPeer(item)}
                          >
                            <ShieldAlert size={14} strokeWidth={2} aria-hidden="true" />
                            {t.relations.report}
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="relation__side">
          <PairingPanel
            api={api}
            relations={relations}
            onRelationsChanged={() => loadRelations(api, true)}
            onError={setError}
            onNotice={setNotice}
            copyText={copyText}
          />

          <div className="relation__card">
            <div className="relation__card-head">
              <h3>
                <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                {t.accountSection}
              </h3>
            </div>
            {accountOpen ? (
              <AccountPanel
                api={api}
                hasSession
                initialMode="attach"
                onSession={adoptSession}
                onClose={() => setAccountOpen(false)}
              />
            ) : (
              <button type="button" className="relation__link" onClick={() => setAccountOpen(true)}>
                <UserPlus size={14} strokeWidth={2} aria-hidden="true" />
                {t.attachEntry}
              </button>
            )}
          </div>

          <div className="relation__card relation__foot-card">
            <button type="button" className="relation__link relation__logout" onClick={logoutLocal}>
              <LogOut size={14} strokeWidth={2} aria-hidden="true" />
              {t.relations.logout}
            </button>
            <p className="relation__hint">{t.relations.logoutHint}</p>
          </div>
        </div>
      </div>

      {error && <p className="relation__error" role="alert">{error}</p>}
      {notice && <p className="relation__notice" role="status">{notice}</p>}
      <IpDisclosure open={ipOpen} onConfirm={confirmIpDisclosure} onCancel={cancelIpDisclosure} />
    </section>
  );
}
