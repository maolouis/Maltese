// 双向配对面板（T-56）。
//
// 流程：A 生成 10 位码 → B 输入 A 的码（claim）→ A 输入 B 的码（claim）
// → 候选进入 awaiting_confirmations → 两端各点「确认」→ 服务端在同一事务里
// 写入关系。没有任何单方自动绑定路径，这里也不做乐观 UI：状态全部来自服务端。

import { useEffect, useMemo, useState } from "react";
import { Check, Copy, KeyRound, Link2, RefreshCw, ShieldQuestion, X } from "lucide-react";
import { useTranslation } from "../../i18n";
import {
  PAIR_CODE_PATTERN,
  candidateDisplayState,
  describeError,
  type PairCandidate,
  type PairCodeInfo,
  type PairingDisplayState,
  type RelationApi,
  type RelationSummary,
} from "./api";

interface PairingPanelProps {
  api: RelationApi;
  /** 已配对关系列表：用来把「候选还停在 active」的残留状态对账成已解除。 */
  relations: RelationSummary[];
  onRelationsChanged: () => Promise<void> | void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
  copyText: (text: string) => Promise<string>;
}

function clock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${(safe % 60).toString().padStart(2, "0")}`;
}

export function PairingPanel({ api, relations, onRelationsChanged, onError, onNotice, copyText }: PairingPanelProps) {
  const t = useTranslation().relation;
  const [codeInfo, setCodeInfo] = useState<PairCodeInfo | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [claimCode, setClaimCode] = useState("");
  const [candidates, setCandidates] = useState<PairCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");

  const relationStatusByPeer = useMemo(() => {
    const map = new Map<string, RelationSummary["status"]>();
    for (const item of relations) map.set(item.peer.account_id, item.status);
    return map;
  }, [relations]);
  const displayState = (candidate: PairCandidate): PairingDisplayState =>
    candidateDisplayState(candidate, relationStatusByPeer.get(candidate.peer.account_id));

  const loadCandidates = async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      setCandidates(await api.listCandidates());
    } catch (reason) {
      onError(describeError(reason, t.errors));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadCandidates(true);
    const timer = window.setInterval(() => void loadCandidates(true), 15_000);
    return () => window.clearInterval(timer);
    // api 每次 render 重建，用账号维度当依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.session?.account_id]);

  useEffect(() => {
    if (!codeInfo) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [codeInfo]);

  const pending = useMemo(
    () => candidates.filter((item) => item.state === "waiting_reciprocal" || item.state === "awaiting_confirmations"),
    [candidates],
  );
  const resolved = useMemo(
    () => candidates.filter((item) => item.state !== "waiting_reciprocal" && item.state !== "awaiting_confirmations"),
    [candidates],
  );

  const createCode = async () => {
    setBusy("code");
    onError("");
    try {
      const info = await api.createPairCode();
      setCodeInfo(info);
      setNow(Date.now());
      onNotice(t.pairing.codeCreated);
    } catch (reason) {
      onError(describeError(reason, t.errors));
    } finally {
      setBusy("");
    }
  };

  const revokeCode = async () => {
    setBusy("revoke");
    try {
      await api.revokePairCode();
      setCodeInfo(null);
      onNotice(t.pairing.codeRevoked);
    } catch (reason) {
      onError(describeError(reason, t.errors));
    } finally {
      setBusy("");
    }
  };

  const claim = async () => {
    const code = claimCode.trim().toUpperCase();
    if (!PAIR_CODE_PATTERN.test(code)) {
      onError(t.pairing.claimInvalid);
      return;
    }
    setBusy("claim");
    onError("");
    try {
      const candidate = await api.claim(code);
      setClaimCode("");
      onNotice(t.pairing.claimOk(candidate.peer.display_name));
      await loadCandidates(true);
      await onRelationsChanged();
    } catch (reason) {
      onError(describeError(reason, t.errors));
    } finally {
      setBusy("");
    }
  };

  const act = async (candidate: PairCandidate, action: "confirm" | "cancel" | "reject") => {
    setBusy(`${action}:${candidate.candidate_id}`);
    onError("");
    try {
      const next =
        action === "confirm"
          ? await api.confirmCandidate(candidate.candidate_id)
          : action === "cancel"
            ? await api.cancelCandidate(candidate.candidate_id)
            : await api.rejectCandidate(candidate.candidate_id);
      if (next.state === "active") onNotice(t.pairing.accepted(next.peer.display_name));
      else if (action === "cancel") onNotice(t.pairing.cancelled);
      else if (action === "reject") onNotice(t.pairing.rejected);
      else onNotice(t.pairing.confirmedWaiting(next.peer.display_name));
      await loadCandidates(true);
      await onRelationsChanged();
    } catch (reason) {
      onError(describeError(reason, t.errors));
    } finally {
      setBusy("");
    }
  };

  const stateLabel = (state: PairingDisplayState): string => {
    if (state === "waiting_reciprocal") return t.pairing.stateWaiting;
    if (state === "awaiting_confirmations") return t.pairing.stateAwaiting;
    if (state === "active") return t.pairing.stateActive;
    if (state === "cancelled") return t.pairing.stateCancelled;
    if (state === "rejected") return t.pairing.stateRejected;
    if (state === "expired") return t.pairing.stateExpired;
    if (state === "revoked") return t.relations.statusRevoked;
    return t.pairing.stateBlocked;
  };

  const codeRemaining = codeInfo ? Math.max(0, codeInfo.expires_at - Math.floor(now / 1000)) : 0;

  return (
    <>
      <div className="relation__card">
        <div className="relation__card-head">
          <h3>
            <Link2 size={16} strokeWidth={2} aria-hidden="true" />
            {t.pairing.codeTitle}
          </h3>
          <button type="button" className="relation__link" disabled={loading} onClick={() => void loadCandidates()}>
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            {loading ? t.pairing.loading : t.pairing.refresh}
          </button>
        </div>
        <p className="relation__hint">{t.pairing.codeLead}</p>
        <button
          type="button"
          className="relation__primary"
          disabled={busy === "code"}
          onClick={() => void createCode()}
        >
          <KeyRound size={16} strokeWidth={2} aria-hidden="true" />
          {codeInfo ? t.pairing.replaceCode : t.pairing.createCode}
        </button>
        {codeInfo && (
          <div className="relation__invite">
            <strong className="relation__invite-code">{codeInfo.code}</strong>
            <span className={codeRemaining > 0 ? "relation__timer" : "relation__timer is-over"}>
              {codeRemaining > 0 ? t.pairing.remaining(clock(codeRemaining)) : t.pairing.expired}
            </span>
            <button
              type="button"
              className="relation__link"
              onClick={() => void copyText(codeInfo.code).then((text) => onNotice(text))}
            >
              <Copy size={14} strokeWidth={2} aria-hidden="true" />
              {t.pairing.copy}
            </button>
            <button type="button" className="relation__link" disabled={busy === "revoke"} onClick={() => void revokeCode()}>
              <X size={14} strokeWidth={2} aria-hidden="true" />
              {t.pairing.revoke}
            </button>
          </div>
        )}
      </div>

      <div className="relation__card">
        <div className="relation__card-head">
          <h3>
            <Check size={16} strokeWidth={2} aria-hidden="true" />
            {t.pairing.claimTitle}
          </h3>
        </div>
        <p className="relation__hint">{t.pairing.claimLead}</p>
        <div className="relation__join">
          <input
            value={claimCode}
            maxLength={10}
            spellCheck={false}
            placeholder={t.pairing.claimHint}
            onChange={(event) => setClaimCode(event.currentTarget.value.toUpperCase().slice(0, 10))}
            onKeyDown={(event) => {
              if (event.key === "Enter") void claim();
            }}
          />
          <button type="button" disabled={busy === "claim"} onClick={() => void claim()}>
            {t.pairing.claim}
          </button>
        </div>
      </div>

      <div className="relation__card">
        <div className="relation__card-head">
          <h3>
            <ShieldQuestion size={16} strokeWidth={2} aria-hidden="true" />
            {t.pairing.candidatesTitle}
          </h3>
          <span className="relation__count">{pending.length}</span>
        </div>
        {candidates.length === 0 ? (
          <p className="relation__empty">{t.pairing.empty}</p>
        ) : (
          <ul className="relation__list">
            {[...pending, ...resolved].map((candidate) => {
              const shown = displayState(candidate);
              return (
                <li key={candidate.candidate_id} className={`relation__row relation__row--${shown}`}>
                  <span className="relation__avatar" aria-hidden="true">
                    {(candidate.peer.display_name || "?").slice(0, 1)}
                  </span>
                  <div className="relation__peer">
                    <strong>{candidate.peer.display_name}</strong>
                    <span className="relation__status">{stateLabel(shown)}</span>
                    <span className="relation__hint">
                      {candidate.self_requested ? t.pairing.youRequested : candidate.peer_requested ? t.pairing.peerRequested : t.pairing.youRequested}
                      {candidate.self_confirmed ? ` · ${t.pairing.youConfirmed}` : ""}
                      {candidate.peer_confirmed ? ` · ${t.pairing.peerConfirmed}` : ""}
                    </span>
                  </div>
                  {candidate.state === "awaiting_confirmations" && (
                    <div className="relation__row-actions">
                      <button
                        type="button"
                        className="relation__primary"
                        disabled={candidate.self_confirmed || busy === `confirm:${candidate.candidate_id}`}
                        onClick={() => void act(candidate, "confirm")}
                      >
                        {candidate.self_confirmed ? t.pairing.waitingPeer : t.pairing.confirm}
                      </button>
                      <button
                        type="button"
                        className="relation__danger"
                        disabled={busy === `cancel:${candidate.candidate_id}`}
                        onClick={() => void act(candidate, "cancel")}
                      >
                        {t.pairing.cancel}
                      </button>
                    </div>
                  )}
                  {candidate.state === "waiting_reciprocal" && (
                    <button
                      type="button"
                      className="relation__danger"
                      disabled={busy === `cancel:${candidate.candidate_id}`}
                      onClick={() => void act(candidate, "cancel")}
                    >
                      {t.pairing.cancel}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="relation__hint">{t.pairing.candidateHint}</p>
      </div>
    </>
  );
}
