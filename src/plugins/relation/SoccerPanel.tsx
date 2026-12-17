import { useEffect, useRef, useState } from "react";
import { characterFramesForState } from "../../petCharacters";
import { useTranslation } from "../../i18n";
import type { RelationApi, RelationSession, RelationSummary } from "./api";
import { SoccerSync, soccerRetryDelay, type SoccerSyncState } from "./soccerSync";
import { isVisibleSoccerInvite } from "./soccerInvitationNotice";
import type { SoccerAction, SoccerDirection, SoccerSceneAdapter, SoccerSnapshot } from "./soccerTypes";
import "./SoccerPanel.css";

type Props = { api: RelationApi; relation: RelationSummary; self: RelationSession };

function Dog({ character, action }: { character: "xiaobai" | "xiaojimao"; action: string }) {
  const [failed, setFailed] = useState(false);
  const src = characterFramesForState(character, action, { ownOnly: true })[0];
  useEffect(() => setFailed(false), [src]);
  return src && !failed ? <img src={src} onError={() => setFailed(true)} alt="" /> : <span aria-hidden="true">🐕</span>;
}

/** A semantic scene consumer: it never computes a goal or changes the server score. */
function GameScene({ snapshot }: { snapshot: SoccerSnapshot }) {
  const t = useTranslation().relation.soccer;
  const round = snapshot.rounds.find(item => item.turn === snapshot.turn);
  const last = [...snapshot.rounds].reverse().find(item => item.settled_at !== null);
  const direction = round?.shot ?? round?.save ?? last?.shot ?? "center";
  const action = round?.shot_ready || round?.shot ? "play" : "idle";
  return <div className="soccer-scene" aria-label={t.title}>
    <div className="soccer-scene__goal" />
    <div className="soccer-scene__dog soccer-scene__dog--left"><Dog character="xiaobai" action={action} /></div>
    <div className={`soccer-scene__ball soccer-scene__ball--${direction}`} role="img" aria-label={t.ball}>⚽</div>
    <div className="soccer-scene__dog soccer-scene__dog--right"><Dog character="xiaojimao" action={round?.save_ready || round?.save ? "play" : "idle"} /></div>
    {last && <span className="soccer-scene__result">{last.goal ? t.goal : t.saved}</span>}
  </div>;
}

function Field({ api, relation, self, onClose, waitForWatch }: Props & { onClose: () => void; waitForWatch: () => Promise<unknown> }) {
  const t = useTranslation().relation.soccer;
  const [state, setState] = useState<SoccerSyncState>({ snapshot: null, pending: false, error: null });
  const [scene, setScene] = useState<SoccerSnapshot | null>(null);
  const [ready, setReady] = useState(false);
  const [working, setWorking] = useState(false);
  const [localError, setLocalError] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const syncRef = useRef<SoccerSync | null>(null);
  const apiRef = useRef(api);

  useEffect(() => {
    let alive = true;
    const adapter: SoccerSceneAdapter = { render: snapshot => { if (alive) setScene(snapshot); }, dispose: () => {} };
    const sync = new SoccerSync(apiRef.current, relation.relation_id, next => { if (alive) { setReady(true); setState(next); } }, adapter);
    syncRef.current = sync;
    void waitForWatch().finally(() => { if (alive) sync.start(); });
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => { alive = false; window.clearInterval(timer); sync.stop(); syncRef.current = null; };
  }, [relation.relation_id]);

  const run = async (work: (sync: SoccerSync) => Promise<void>) => {
    const sync = syncRef.current;
    if (!sync || working) return;
    setWorking(true); setLocalError(false);
    try { await work(sync); } catch { setLocalError(true); } finally { setWorking(false); }
  };
  const snapshot = state.snapshot;
  const cooling = (state.retryAt ?? 0) > Date.now();
  const busy = working || state.pending || cooling;
  const forbidden = typeof state.error === "object" && state.error !== null && "status" in state.error && state.error.status === 403;
  const round = snapshot?.rounds.find(item => item.turn === snapshot.turn);
  const settled = snapshot && [...snapshot.rounds].reverse().find(item => item.settled_at !== null);
  const attacker = round?.attacker === self.account_id;
  const acted = attacker ? !!(round?.shot_ready || round?.shot) : !!(round?.save_ready || round?.save);
  const directions: SoccerDirection[] = ["left", "center", "right"];
  const action = (value: SoccerAction) => void run(sync => sync.act(value));
  const close = () => { if (snapshot?.status !== "playing" || window.confirm(t.closeConfirm)) onClose(); };
  const yourScore = self.account_id < relation.peer.account_id ? snapshot?.score_lo : snapshot?.score_hi;
  const theirScore = self.account_id < relation.peer.account_id ? snapshot?.score_hi : snapshot?.score_lo;
  const terminal = snapshot && !["pending", "playing"].includes(snapshot.status);
  return <div className="soccer-field">
    <div className="soccer-field__top"><strong>{t.title}</strong><button type="button" onClick={close}>{t.close}</button></div>
    {!ready && <p role="status">{t.loading}</p>}
    {(state.error || localError) && <p role="alert">{forbidden ? t.forbidden : t.error}</p>}
    {state.pending && <button type="button" disabled={working || cooling} onClick={() => void run(sync => sync.retry())}>{t.retry}</button>}
    {ready && !snapshot && !forbidden && <><p>{t.startHint}</p><button type="button" disabled={busy} onClick={() => void run(sync => sync.create())}>{t.invite}</button></>}
    {snapshot?.status === "pending" && <div className="soccer-field__invite">
      <p role="status">{snapshot.inviter_account === self.account_id ? t.outgoing : t.incoming}</p>
      <small>{t.remaining}: {Math.max(0, snapshot.deadline_at - now)}s</small>
      {snapshot.inviter_account === self.account_id ? <button type="button" disabled={busy} onClick={() => void run(sync => sync.invitation("cancel"))}>{t.cancel}</button> : <div className="soccer-field__controls"><button type="button" disabled={busy} onClick={() => void run(sync => sync.invitation("accept"))}>{t.accept}</button><button type="button" disabled={busy} onClick={() => void run(sync => sync.invitation("reject"))}>{t.reject}</button></div>}
    </div>}
    {snapshot && snapshot.status !== "pending" && !["rejected", "cancelled", "expired"].includes(snapshot.status) && <>
      <div className="soccer-field__score"><span>{t.you} <b>{yourScore}</b></span><span>—</span><span><b>{theirScore}</b> {relation.peer.display_name || t.peer}</span></div>
      <p className="soccer-field__round">{t.round} {snapshot.turn} / 6 {snapshot.status === "playing" && snapshot.paused_at === null && `· ${t.remaining} ${Math.max(0, snapshot.deadline_at - now)}s`}</p>
      {scene && <GameScene snapshot={scene} />}
      {settled && <p className="soccer-field__round">{t.round} {settled.turn}: {t.shot} {settled.shot ? t[settled.shot] : "—"} · {t.save} {settled.save ? t[settled.save] : "—"}</p>}
      {snapshot.status === "playing" && <>
        <p className="soccer-field__round">{t.leaveWarning}</p>
        <p role="status">{snapshot.paused_at !== null ? t.paused : acted ? t.waiting : attacker ? t.attack : t.defend}{round?.passed ? ` · ${t.passed}` : ""}{round?.shot ? ` · ${t.shot} ${t[round.shot]}` : ""}{round?.save ? ` · ${t.save} ${t[round.save]}` : ""}</p>
        {!acted && <div className="soccer-field__controls" aria-label={attacker ? t.shot : t.save}>
          {directions.map(direction => <button key={direction} type="button" disabled={busy || snapshot.paused_at !== null} onClick={() => action({kind:attacker ? "shot" : "save",direction})}>{attacker ? t.shot : t.save} · {t[direction]}</button>)}
          {attacker && !round?.passed && <button type="button" disabled={busy || snapshot.paused_at !== null} onClick={() => action({kind:"pass"})}>{t.pass}</button>}
        </div>}
        <button type="button" className="soccer-field__resign" disabled={busy} onClick={() => { if (window.confirm(t.resignConfirm)) void run(sync => sync.resign()); }}>{t.resign}</button>
      </>}
    </>}
    {terminal && <div role="status" className="soccer-field__end"><strong>{snapshot.status === "rejected" ? t.rejected : snapshot.status === "cancelled" ? t.cancelled : snapshot.status === "expired" ? t.expired : snapshot.status === "aborted" ? t.aborted : snapshot.winner_account === null ? t.draw : snapshot.winner_account === self.account_id ? t.won : t.lost}</strong>{snapshot.end_reason === "resigned" && <span>{t.resigned}</span>}{snapshot.end_reason === "disconnect" && <span>{t.disconnected}</span>}<button type="button" disabled={busy || forbidden} onClick={() => void run(sync => sync.create())}>{t.invite}</button></div>}
  </div>;
}

export function SoccerPanel(props: Props) {
  const t = useTranslation().relation.soccer;
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState(false);
  const apiRef = useRef(props.api);
  const inFlight = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (open) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      const request = apiRef.current.soccerActive(props.relation.relation_id);
      inFlight.current = request;
      void request.then(snapshot => {
        if (!alive) return;
        const valid = isVisibleSoccerInvite(snapshot, props.self.account_id, Date.now());
        setFound(valid);
        const expiresAt = valid && snapshot ? snapshot.deadline_at * 1000 : 0;
        timer = setTimeout(() => { if (expiresAt && Date.now() >= expiresAt) setFound(false); watch(); }, valid ? Math.min(10_000, Math.max(1, expiresAt - Date.now())) : 10_000);
      }, error => {
        if (!alive) return;
        setFound(false);
        if (typeof error === "object" && error !== null && "status" in error && error.status === 403) return;
        timer = setTimeout(watch, Math.max(10_000, soccerRetryDelay(error)));
      });
    };
    setFound(false);
    watch();
    return () => { alive = false; if (timer !== undefined) clearTimeout(timer); };
  }, [open, props.relation.relation_id]);
  return <section className="relation__card soccer-panel" aria-label={t.title}>
    {open ? <Field {...props} waitForWatch={() => inFlight.current.catch(() => {})} onClose={() => setOpen(false)} /> : <div className="soccer-panel__entry"><div><strong>{t.title}</strong><p>{found ? t.found : t.startHint}</p></div><button type="button" onClick={() => setOpen(true)}>{t.open}{found ? " •" : ""}</button></div>}
  </section>;
}
