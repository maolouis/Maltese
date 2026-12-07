// 「关系」插件（2.0.9 M2）：邀请制账号、1:1 关系、对方状态卡、P2P / Workers 中转。
//
// 边界：只做账号/关系与状态；没有聊天、没有桌面常驻窗口、不展示聊天正文。
import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, Copy, KeyRound, Link2, LogOut, RefreshCw, ShieldAlert, Unlink, UserPlus } from "lucide-react";
import {
  RelationApi,
  RelationApiError,
  clearSession,
  formatRecoveryCode,
  generateRecoveryCode,
  loadBaseUrl,
  loadSession,
  saveBaseUrl,
  saveSession,
  sha256Hex,
  type InviteInfo,
  type PeerPresence,
  type RelationSession,
  type RelationSummary,
} from "./api";
import { PresenceTracker, readLocalPresence, type LocalPresence } from "./presence";
import { PeerRtcClient, type PresenceSignal, type TransportState } from "./rtc";
import { PeerStatusCard } from "./PeerStatusCard";
import { IpDisclosure } from "./IpDisclosure";
import { RemindersPanel } from "./RemindersPanel";
import { clearReminderData, pauseReminders } from "./reminderRuntime";
import "./RelationPlugin.css";

const RECOVERY_PENDING_KEY = "maltese-relation:pending-recovery";
const RECOVERY_ACK_KEY = "maltese-relation:recovery-acked";
const RELAY_ONLY_KEY = "maltese-relation:relay-only";
const IP_ACK_KEY = "maltese-relation:ip-disclosure-acked";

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

function countdown(expiresAt: number, now: number): string {
  const remain = Math.max(0, expiresAt - now);
  const minutes = Math.floor(remain / 60);
  const seconds = remain % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function statusLabel(status: RelationSummary["status"]): string {
  if (status === "active") return "已绑定";
  if (status === "revoked") return "已解绑";
  if (status === "blocked") return "已拉黑";
  return "待确认";
}

export function RelationPlugin() {
  const [baseUrl, setBaseUrl] = useState(loadBaseUrl);
  const [baseDraft, setBaseDraft] = useState(loadBaseUrl);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [session, setSession] = useState<RelationSession | null>(loadSession);
  const [relations, setRelations] = useState<RelationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [inviteCode, setInviteCode] = useState("");
  const [deviceName, setDeviceName] = useState("我的电脑");
  const [recoveryCode, setRecoveryCode] = useState(generateRecoveryCode);
  const [registering, setRegistering] = useState(false);
  const [pendingRecovery, setPendingRecovery] = useState<string | null>(pendingRecoveryFromStorage);
  const [acked, setAcked] = useState(recoveryAcked);

  const [inviteInfo, setInviteInfo] = useState<InviteInfo | null>(null);
  const [now, setNow] = useState(Date.now());
  const [acceptCode, setAcceptCode] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [unbindArmed, setUnbindArmed] = useState("");
  const [peer, setPeer] = useState<PeerPresence | null>(null);
  const [transport, setTransport] = useState<TransportState>("idle");
  const [relayOnly, setRelayOnly] = useState(() => readFlag(RELAY_ONLY_KEY));
  const [ipAcked, setIpAcked] = useState(() => readFlag(IP_ACK_KEY));
  const [ipOpen, setIpOpen] = useState(false);
  const trackerRef = useRef<PresenceTracker | null>(null);
  const rtcRef = useRef<PeerRtcClient | null>(null);

  const api = new RelationApi(baseUrl, session, (next) => {
    setSession(next);
    saveSession(next);
  });
  const activeRelation = relations.find((item) => item.status === "active") ?? null;
  const activeRelationId = activeRelation?.relation_id ?? null;

  const loadRelations = async (target: RelationApi, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const list = await target.list();
      setRelations(list);
      setError("");
    } catch (err) {
      setError(err instanceof RelationApiError ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!session || pendingRecovery) return;
    const target = new RelationApi(baseUrl, session, (next) => {
      setSession(next);
      saveSession(next);
    });
    void loadRelations(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.device_token, baseUrl, pendingRecovery]);

  useEffect(() => {
    if (!inviteInfo) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [inviteInfo]);

  /* ------------------------- M2 Presence / RTC ------------------------- */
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

    const target = new RelationApi(baseUrl, session, (next) => {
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
  }, [session?.device_token, baseUrl, activeRelationId, relayOnly, ipAcked]);

  useEffect(() => {
    if (activeRelationId && !ipAcked && !relayOnly) setIpOpen(true);
  }, [activeRelationId, ipAcked, relayOnly]);

  const register = async () => {
    const code = inviteCode.trim();
    if (!/^\d{8}$/.test(code)) {
      setError("邀请码是 8 位数字，请向已注册的朋友获取");
      return;
    }
    if (!deviceName.trim()) {
      setError("先给这台设备起个名字，对方会看到它");
      return;
    }
    setRegistering(true);
    setError("");
    try {
      const recoveryHash = await sha256Hex(recoveryCode);
      const next = await api.register({
        invite_code: code,
        device_name: deviceName.trim(),
        recovery_code_hash: recoveryHash,
      });
      saveSession(next);
      setSession(next);
      setPendingRecovery(recoveryCode);
      rememberPendingRecovery(recoveryCode);
      setAcked(false);
      resetRecoveryAck();
      setInviteInfo(null);
      setNotice("注册成功，先把恢复码抄下来");
    } catch (err) {
      setError(err instanceof RelationApiError ? `${err.message}（${err.code}）` : String(err));
    } finally {
      setRegistering(false);
    }
  };

  const acknowledgeRecovery = () => {
    setAcked(true);
    markRecoveryAcked();
    setPendingRecovery(null);
    rememberPendingRecovery(null);
    setRecoveryCode(generateRecoveryCode);
    setNotice("恢复码已确认；它不会再显示第二次");
  };

  const createInvite = async () => {
    setBusyAction("invite");
    setError("");
    try {
      const info = await api.createInvite();
      setInviteInfo(info);
      setNow(Date.now());
      setNotice("邀请码 10 分钟内有效，只能使用一次");
    } catch (err) {
      setError(err instanceof RelationApiError ? err.message : String(err));
    } finally {
      setBusyAction("");
    }
  };

  const acceptInvite = async () => {
    const code = acceptCode.trim();
    if (!/^\d{8}$/.test(code)) {
      setError("对方给的是 8 位数字邀请码");
      return;
    }
    setBusyAction("accept");
    setError("");
    try {
      const result = await api.accept(code);
      setAcceptCode("");
      setNotice(`已与 ${result.peer.display_name} 绑定`);
      await loadRelations(api, true);
    } catch (err) {
      setError(err instanceof RelationApiError ? `${err.message}（${err.code}）` : String(err));
    } finally {
      setBusyAction("");
    }
  };

  const unbind = async (relationId: string) => {
    if (unbindArmed !== relationId) {
      setUnbindArmed(relationId);
      return;
    }
    setBusyAction(relationId);
    setError("");
    try {
      const lastActive = relations.filter((item) => item.status === "active").length <= 1;
      await api.revoke(relationId);
      if (lastActive && session) pauseReminders(session.account_id, "relation_unbound");
      setUnbindArmed("");
      setNotice("已解绑；对方不会再看到这段关系");
      await loadRelations(api, true);
    } catch (err) {
      setError(err instanceof RelationApiError ? err.message : String(err));
    } finally {
      setBusyAction("");
    }
  };

  const saveEndpoint = () => {
    const next = baseDraft.trim().replace(/\/$/, "");
    if (!/^https?:\/\//i.test(next)) {
      setError("API 地址需要以 http:// 或 https:// 开头");
      return;
    }
    saveBaseUrl(next);
    setBaseUrl(next);
    setSettingsOpen(false);
    setError("");
    setNotice("API 地址已保存");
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
    setInviteInfo(null);
    setNotice("已清除本机登录；账号仍保留在服务端");
  };

  /* ------------------------------- 注册页 ------------------------------- */
  if (!session || pendingRecovery) {
    const showingRecovery = Boolean(pendingRecovery);
    return (
      <section className="relation" aria-label="关系">
        <div className="relation__intro">
          <div className="relation__hero">
            <span className="relation__eyebrow">Maltese 2.0.9 · 邀请制内测</span>
            <h2 className="relation__title">先有一个被邀请的账号</h2>
            <p className="relation__lead">
              关系插件只做账号与 1:1 关系：注册、绑定、解绑。没有聊天，也不会上传聊天正文。
              每个邀请码 10 分钟内有效、只能使用一次。
            </p>
          </div>

          {showingRecovery ? (
            <div className="relation__card relation__recovery">
              <span className="relation__recovery-badge">
                <ShieldAlert size={16} strokeWidth={2} aria-hidden="true" />
                只显示这一次
              </span>
              <h3>你的恢复码</h3>
              <p className="relation__recovery-code">{formatRecoveryCode(pendingRecovery ?? "")}</p>
              <p className="relation__hint">
                抄在纸上或密码管理器里。服务端只保存它的 SHA-256 哈希；关闭后无法再查看，丢失后账号无法找回。
              </p>
              <label className="relation__check">
                <input type="checkbox" checked={acked} onChange={(event) => setAcked(event.currentTarget.checked)} />
                我已经抄写并确认保存
              </label>
              <button type="button" className="relation__primary" disabled={!acked} onClick={acknowledgeRecovery}>
                进入关系面板
              </button>
            </div>
          ) : (
            <div className="relation__card">
              <h3>用邀请码注册</h3>
              <label className="relation__field">
                <span>服务端地址</span>
                <input
                  value={baseDraft}
                  spellCheck={false}
                  placeholder="http://127.0.0.1:8787"
                  onChange={(event) => setBaseDraft(event.currentTarget.value)}
                  onBlur={() => {
                    saveBaseUrl(baseDraft);
                    setBaseUrl(baseDraft.trim().replace(/\/$/, ""));
                  }}
                />
              </label>
              <label className="relation__field">
                <span>8 位邀请码</span>
                <input
                  value={inviteCode}
                  inputMode="numeric"
                  maxLength={8}
                  placeholder="例如 12345678"
                  onChange={(event) => setInviteCode(event.currentTarget.value.replace(/\D/g, "").slice(0, 8))}
                />
              </label>
              <label className="relation__field">
                <span>这台设备的称呼</span>
                <input
                  value={deviceName}
                  maxLength={32}
                  placeholder="对方看到的展示名"
                  onChange={(event) => setDeviceName(event.currentTarget.value)}
                />
              </label>
              <div className="relation__recovery-preview">
                <span>本机将生成一次性恢复码</span>
                <strong>{formatRecoveryCode(recoveryCode)}</strong>
                <button type="button" className="relation__link" onClick={() => setRecoveryCode(generateRecoveryCode())}>
                  换一个
                </button>
              </div>
              <button type="button" className="relation__primary" disabled={registering} onClick={() => void register()}>
                <UserPlus size={16} strokeWidth={2} aria-hidden="true" />
                {registering ? "注册中…" : "注册并加入"}
              </button>
              <p className="relation__hint">没有邀请码就无法注册；首个账号由管理员用引导码开通。</p>
            </div>
          )}
        </div>
        {error && <p className="relation__error" role="alert">{error}</p>}
        {notice && <p className="relation__notice" role="status">{notice}</p>}
      </section>
    );
  }

  /* ------------------------------- 关系面板 ------------------------------ */
  const activeRelations = relations.filter((item) => item.status === "active");
  const inviteRemaining = inviteInfo ? Math.max(0, inviteInfo.expires_at - Math.floor(now / 1000)) : 0;

  return (
    <section className="relation" aria-label="关系">
      <header className="relation__head">
        <div>
          <span className="relation__eyebrow">关系 · 邀请制</span>
          <h2 className="relation__title relation__title--small">{session.display_name}</h2>
          <span className="relation__account">{session.account_id.slice(0, 8)}…</span>
        </div>
        <div className="relation__head-actions">
          <button type="button" onClick={() => void loadRelations(api)} disabled={loading}>
            <RefreshCw size={15} strokeWidth={2} aria-hidden="true" />
            {loading ? "刷新中" : "刷新"}
          </button>
          <button type="button" onClick={() => setSettingsOpen((value) => !value)}>
            连接设置
          </button>
        </div>
      </header>

      {!acked && (
        <p className="relation__warn" role="status">
          <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
          恢复码确认状态未知：如果注册时没有抄写，账号将无法找回。
        </p>
      )}

      {settingsOpen && (
        <div className="relation__card relation__settings">
          <label className="relation__field">
            <span>服务端地址</span>
            <input value={baseDraft} spellCheck={false} onChange={(event) => setBaseDraft(event.currentTarget.value)} />
          </label>
          <button type="button" className="relation__primary" onClick={saveEndpoint}>
            保存地址
          </button>
        </div>
      )}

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
            <h3>已绑定关系</h3>
            <span className="relation__count">{activeRelations.length}</span>
          </div>
          {relations.length === 0 ? (
            <p className="relation__empty">还没有关系。生成一个邀请码，或者输入对方的邀请码。</p>
          ) : (
            <ul className="relation__list">
              {relations.map((item) => (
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
                  {item.status === "active" && (
                    <button
                      type="button"
                      className={`relation__danger${unbindArmed === item.relation_id ? " is-armed" : ""}`}
                      disabled={busyAction === item.relation_id}
                      onClick={() => void unbind(item.relation_id)}
                    >
                      <Unlink size={14} strokeWidth={2} aria-hidden="true" />
                      {unbindArmed === item.relation_id ? "确认解绑？" : "解绑"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="relation__side">
          <div className="relation__card">
            <div className="relation__card-head">
              <h3>
                <Link2 size={16} strokeWidth={2} aria-hidden="true" />
                邀请对方
              </h3>
            </div>
            <button type="button" className="relation__primary" disabled={busyAction === "invite"} onClick={() => void createInvite()}>
              <KeyRound size={16} strokeWidth={2} aria-hidden="true" />
              生成 8 位邀请码
            </button>
            {inviteInfo && (
              <div className="relation__invite">
                <strong className="relation__invite-code">{inviteInfo.code}</strong>
                <span className={inviteRemaining > 0 ? "relation__timer" : "relation__timer is-over"}>
                  {inviteRemaining > 0 ? `剩余 ${countdown(inviteInfo.expires_at, Math.floor(now / 1000))}` : "已过期，重新生成"}
                </span>
                <button
                  type="button"
                  className="relation__link"
                  onClick={() => void copyText(inviteInfo.code).then((text) => setNotice(text))}
                >
                  <Copy size={14} strokeWidth={2} aria-hidden="true" />
                  复制
                </button>
              </div>
            )}
            <p className="relation__hint">一次性、10 分钟过期；对方若还没账号，可以拿它注册。</p>
          </div>

          <div className="relation__card">
            <div className="relation__card-head">
              <h3>
                <Check size={16} strokeWidth={2} aria-hidden="true" />
                输入对方的邀请码
              </h3>
            </div>
            <div className="relation__join">
              <input
                value={acceptCode}
                inputMode="numeric"
                maxLength={8}
                placeholder="8 位数字"
                onChange={(event) => setAcceptCode(event.currentTarget.value.replace(/\D/g, "").slice(0, 8))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void acceptInvite();
                }}
              />
              <button type="button" disabled={busyAction === "accept"} onClick={() => void acceptInvite()}>
                绑定
              </button>
            </div>
            <p className="relation__hint">绑定成功后双方都会在列表里看到对方。</p>
          </div>

          <div className="relation__card relation__foot-card">
            <button type="button" className="relation__link relation__logout" onClick={logoutLocal}>
              <LogOut size={14} strokeWidth={2} aria-hidden="true" />
              清除本机登录
            </button>
            <p className="relation__hint">只清除这台机器上的 token，服务端账号和关系不受影响。</p>
          </div>
        </div>
      </div>

      {error && <p className="relation__error" role="alert">{error}</p>}
      {notice && <p className="relation__notice" role="status">{notice}</p>}
      <IpDisclosure open={ipOpen} onConfirm={confirmIpDisclosure} onCancel={cancelIpDisclosure} />
    </section>
  );
}
