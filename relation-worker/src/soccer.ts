import { authenticate, sha256Hex } from "./auth.ts";
import { UUID_PATTERN, isPlainObject } from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike } from "./db.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";
import { applySoccerAction, settleSoccerRound, soccerAttacker, type Direction, type SoccerAction, type SoccerRound } from "./soccer-rules.ts";

const forbidden = () => errorResponse(403, "forbidden", "Active relationship required.");
const conflict = () => errorResponse(409, "conflict", "Match state or request conflicts.");
const invalid = () => errorResponse(400, "invalid_body", "Invalid soccer request.");
const activeSql = `EXISTS (SELECT 1 FROM relations r WHERE r.relation_id=soccer_matches.relation_id AND r.status='active'
  AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo)))`;

interface Match {
  match_id: string; relation_id: string; first_attacker: string; status: string; turn: number; version: number;
  score_lo: number; score_hi: number; deadline_at: number; last_seen_lo: number; last_seen_hi: number;
  paused_at: number | null;
  winner_account: string | null; end_reason: string | null; account_lo: string; account_hi: string;
  relation_status: string; blocked: number;
}
interface Round { turn: number; attacker: string; shot: Direction | null; save: Direction | null; passed: number; goal: number | null; settled_at: number | null }

async function matchFor(db: D1DatabaseLike, id: string, account: string): Promise<Match | null> {
  return db.prepare(`SELECT m.*, r.account_lo, r.account_hi, r.status AS relation_status,
    EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo)) AS blocked
    FROM soccer_matches m JOIN relations r ON r.relation_id=m.relation_id
    WHERE m.match_id=? AND (r.account_lo=? OR r.account_hi=?)`).bind(id, account, account).first<Match>();
}

async function snapshot(db: D1DatabaseLike, m: Match, actor: string): Promise<Response> {
  const rows = await db.prepare("SELECT turn,attacker,shot,save,passed,goal,settled_at FROM soccer_rounds WHERE match_id=? ORDER BY turn").bind(m.match_id).all<Round>();
  const rounds = rows.results.map(r => r.settled_at !== null ? r : {
    ...r, shot: r.attacker === actor ? r.shot : null, save: r.attacker !== actor ? r.save : null,
    shot_ready: r.shot !== null, save_ready: r.save !== null,
  });
  return json({ match_id: m.match_id, relation_id: m.relation_id, status: m.status, turn: m.turn, version: m.version,
    score_lo: m.score_lo, score_hi: m.score_hi, deadline_at: m.deadline_at, paused_at: m.paused_at,
    winner_account: m.winner_account, end_reason: m.end_reason, rounds });
}

async function poll(db: D1DatabaseLike, m: Match, actor: string, now: number): Promise<Match | null> {
  if (m.status !== "playing") return m;
  const ownLast = actor === m.account_lo ? m.last_seen_lo : m.last_seen_hi;
  const peerLast = actor === m.account_lo ? m.last_seen_hi : m.last_seen_lo;
  const ownExpired = now - ownLast > 30;
  const peerExpired = now - peerLast > 30;
  const expired = ownExpired || peerExpired;
  const pauseStart = Math.min(ownLast, peerLast) + 6;
  const pauseAt = m.paused_at ?? (now > pauseStart && pauseStart < m.deadline_at ? pauseStart : null);
  const ownColumn = actor === m.account_lo ? "last_seen_lo" : "last_seen_hi";
  const peerOnline = now - peerLast <= 6;
  if (!expired && pauseAt === null && now < m.deadline_at) {
    await db.batch([db.prepare(`UPDATE soccer_matches SET ${ownColumn}=MAX(${ownColumn},?) WHERE match_id=? AND status='playing' AND ${activeSql}`).bind(now,m.match_id)]);
    return matchFor(db,m.match_id,actor);
  }
  if (!expired && pauseAt !== null) {
    const resume = peerOnline;
    const token = crypto.randomUUID();
    const result = await db.batch([db.prepare(`UPDATE soccer_matches SET version=version+1,last_action_id=?,${ownColumn}=MAX(${ownColumn},?),paused_at=?,deadline_at=deadline_at+?,updated_at=? WHERE match_id=? AND version=? AND status='playing' AND last_seen_lo=? AND last_seen_hi=? AND ${activeSql}`)
      .bind(token,now,resume ? null : pauseAt,resume ? Math.max(0,now-pauseAt) : 0,now,m.match_id,m.version,m.last_seen_lo,m.last_seen_hi)]);
    if (!changedRows(result[0])) {
      const fresh = await matchFor(db,m.match_id,actor);
      return fresh && (fresh.version !== m.version || fresh.last_seen_lo !== m.last_seen_lo || fresh.last_seen_hi !== m.last_seen_hi) ? poll(db,fresh,actor,now) : fresh;
    }
    return matchFor(db,m.match_id,actor);
  }
  const winner = ownExpired === peerExpired ? null : ownExpired ? (actor === m.account_lo ? m.account_hi : m.account_lo) : actor;
  const row = await db.prepare("SELECT turn,attacker,shot,save,passed,goal,settled_at FROM soccer_rounds WHERE match_id=? AND turn=?").bind(m.match_id,m.turn).first<Round>();
  if (!row) return null;
  const timeout = !expired && now >= m.deadline_at;
  const round: SoccerRound = {turn:m.turn, attacker:row.attacker, defender:row.attacker === m.account_lo ? m.account_hi : m.account_lo, passed:!!row.passed,shot:row.shot,save:row.save};
  const outcome = timeout ? settleSoccerRound(round, true) : null;
  const scoreLo = m.score_lo + (outcome?.goal && row.attacker === m.account_lo ? 1 : 0);
  const scoreHi = m.score_hi + (outcome?.goal && row.attacker === m.account_hi ? 1 : 0);
  const finished = !!outcome && m.turn === 6;
  const nextTurn = outcome && !finished ? m.turn + 1 : m.turn;
  const finalWinner = expired ? winner : finished ? scoreLo === scoreHi ? null : scoreLo > scoreHi ? m.account_lo : m.account_hi : null;
  const nextAttacker = soccerAttacker(nextTurn,m.first_attacker,m.first_attacker === m.account_lo ? m.account_hi : m.account_lo);
  const token = crypto.randomUUID();
  const result = await db.batch([
    db.prepare(`UPDATE soccer_matches SET version=version+1,last_action_id=?,last_seen_lo=MAX(last_seen_lo,?),last_seen_hi=MAX(last_seen_hi,?),turn=?,score_lo=?,score_hi=?,status=?,winner_account=?,end_reason=?,deadline_at=?,updated_at=? WHERE match_id=? AND version=? AND status='playing' AND last_seen_lo=? AND last_seen_hi=? AND ${activeSql}`)
      .bind(token,actor === m.account_lo ? now : m.last_seen_lo,actor === m.account_hi ? now : m.last_seen_hi,nextTurn,scoreLo,scoreHi,expired ? "finished" : finished ? "finished" : "playing",finalWinner,expired ? "disconnect" : finished ? "completed" : null,outcome && !finished ? now+30 : m.deadline_at,now,m.match_id,m.version,m.last_seen_lo,m.last_seen_hi),
    db.prepare("UPDATE soccer_rounds SET goal=?,settled_at=? WHERE match_id=? AND turn=? AND ?=1 AND EXISTS (SELECT 1 FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=?)")
      .bind(outcome ? Number(outcome.goal) : null,outcome ? now : null,m.match_id,m.turn,outcome ? 1 : 0,m.match_id,m.version+1,token),
    db.prepare("INSERT INTO soccer_rounds(match_id,turn,attacker) SELECT match_id,?,? FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=? AND ?=1")
      .bind(nextTurn,nextAttacker,m.match_id,m.version+1,token,outcome && !finished ? 1 : 0),
  ]);
  if (!changedRows(result[0])) {
    const fresh = await matchFor(db,m.match_id,actor);
    return fresh && (fresh.version !== m.version || fresh.last_seen_lo !== m.last_seen_lo || fresh.last_seen_hi !== m.last_seen_hi) ? poll(db,fresh,actor,now) : fresh;
  }
  return matchFor(db,m.match_id,actor);
}

export async function soccerRoute(ctx: RouteContext, id: string, operation: "create" | "active" | "get" | "act" | "resign"): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;
  const actor = auth.account_id;
  const now = nowSeconds();
  if (operation === "create") {
    const body = await readJsonBody(ctx.request, { maxBytes: 2048 });
    if (!body.ok) return body.response;
    if (!isPlainObject(body.value) || Object.keys(body.value).sort().join(",") !== "client_action_id,relation_id" || typeof body.value.relation_id !== "string" || typeof body.value.client_action_id !== "string" || !UUID_PATTERN.test(body.value.relation_id) || !UUID_PATTERN.test(body.value.client_action_id)) return invalid();
    const relationId = body.value.relation_id;
    const actionId = body.value.client_action_id;
    const hash = await sha256Hex(JSON.stringify({ relation_id: relationId }));
    const prior = await db.prepare("SELECT match_id,request_hash FROM soccer_actions WHERE actor=? AND client_action_id=? AND kind='create'").bind(actor, actionId).first<{match_id:string; request_hash:string}>();
    if (prior) {
      if (prior.request_hash !== hash) return conflict();
      const m = await matchFor(db, prior.match_id, actor);
      return m && m.relation_status === "active" && !m.blocked ? snapshot(db, m, actor) : forbidden();
    }
    const matchId = crypto.randomUUID();
    try {
      const result = await db.batch([
        db.prepare(`INSERT INTO soccer_matches(match_id,relation_id,first_attacker,status,deadline_at,last_seen_lo,last_seen_hi,created_at,updated_at)
          SELECT ?,relation_id,?,'playing',?,?,?,?,? FROM relations r WHERE relation_id=? AND status='active' AND (account_lo=? OR account_hi=?)
          AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo))`).bind(matchId, actor, now + 30, now, now, now, now, relationId, actor, actor),
        db.prepare("INSERT INTO soccer_rounds(match_id,turn,attacker) SELECT match_id,1,first_attacker FROM soccer_matches WHERE match_id=?").bind(matchId),
        db.prepare("INSERT INTO soccer_actions(match_id,client_action_id,actor,turn,kind,request_hash,created_at) SELECT match_id,?,?,1,'create',?,? FROM soccer_matches WHERE match_id=?").bind(actionId, actor, hash, now, matchId),
      ]);
      if (!changedRows(result[0])) return forbidden();
    } catch {
      const replay = await db.prepare("SELECT match_id,request_hash FROM soccer_actions WHERE actor=? AND client_action_id=? AND kind='create'").bind(actor, actionId).first<{match_id:string;request_hash:string}>();
      if (!replay || replay.request_hash !== hash) return conflict();
      const existing = await matchFor(db,replay.match_id,actor);
      return existing && existing.relation_status === "active" && !existing.blocked ? snapshot(db,existing,actor) : forbidden();
    }
    const m = await matchFor(db, matchId, actor);
    return m && m.relation_status === "active" && !m.blocked ? snapshot(db, m, actor) : forbidden();
  }
  if (operation === "active") {
    const relationId = ctx.url.searchParams.get("relation_id") ?? "";
    if (!UUID_PATTERN.test(relationId)) return invalid();
    const row = await db.prepare("SELECT match_id FROM soccer_matches WHERE relation_id=? AND status='playing'").bind(relationId).first<{match_id:string}>();
    if (!row) {
      const relation = await db.prepare("SELECT 1 FROM relations WHERE relation_id=? AND status='active' AND (account_lo=? OR account_hi=?) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_account=relations.account_lo AND b.blocked_account=relations.account_hi) OR (b.blocker_account=relations.account_hi AND b.blocked_account=relations.account_lo))").bind(relationId, actor, actor).first();
      return relation ? json({ match: null }) : forbidden();
    }
    id = row.match_id;
  }
  if (!UUID_PATTERN.test(id)) return invalid();
  const m = await matchFor(db, id, actor);
  if (!m || m.relation_status !== "active" || m.blocked) return forbidden();
  if (operation === "get" || operation === "active") {
    const fresh = await poll(db, m, actor, now);
    return fresh && fresh.relation_status === "active" && !fresh.blocked ? snapshot(db, fresh, actor) : forbidden();
  }
  if (operation === "resign") return resign(ctx, db, m, actor, now);
  return act(ctx, db, m, actor, now);
}

async function resign(ctx: RouteContext, db: D1DatabaseLike, m: Match, actor: string, now: number): Promise<Response> {
  const body = await readJsonBody(ctx.request, {maxBytes:2048});
  if (!body.ok) return body.response;
  const b = body.value;
  if (!isPlainObject(b) || Object.keys(b).sort().join(",") !== "client_action_id,version" || typeof b.client_action_id !== "string" || !UUID_PATTERN.test(b.client_action_id) || !Number.isInteger(b.version)) return invalid();
  const actionId = b.client_action_id;
  const hash = await sha256Hex(JSON.stringify({kind:"resign",version:b.version}));
  const existing = await db.prepare("SELECT request_hash FROM soccer_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(m.match_id,actor,actionId).first<{request_hash:string}>();
  if (existing) return existing.request_hash === hash ? snapshot(db,m,actor) : conflict();
  if (m.status === "playing" && (now - m.last_seen_lo > 30 || now - m.last_seen_hi > 30)) {
    await poll(db,m,actor,now);
    return conflict();
  }
  if (m.status !== "playing" || m.version !== b.version) return conflict();
  const transition = crypto.randomUUID();
  try {
    const result = await db.batch([
      db.prepare(`UPDATE soccer_matches SET status='finished',winner_account=?,end_reason='resigned',updated_at=?,version=version+1,last_action_id=? WHERE match_id=? AND version=? AND status='playing' AND ${activeSql}`)
        .bind(actor === m.account_lo ? m.account_hi : m.account_lo,now,transition,m.match_id,m.version),
      db.prepare("INSERT INTO soccer_actions(match_id,client_action_id,actor,turn,kind,request_hash,created_at) SELECT match_id,?,?,?,'resign',?,? FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=?")
        .bind(actionId,actor,m.turn,hash,now,m.match_id,m.version+1,transition),
    ]);
    if (!changedRows(result[0])) {
      const replay = await db.prepare("SELECT request_hash FROM soccer_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(m.match_id,actor,actionId).first<{request_hash:string}>();
      const current = replay?.request_hash === hash ? await matchFor(db,m.match_id,actor) : null;
      return current && current.relation_status === "active" && !current.blocked ? snapshot(db,current,actor) : conflict();
    }
  } catch { return conflict(); }
  const fresh = await matchFor(db,m.match_id,actor);
  return fresh && fresh.relation_status === "active" && !fresh.blocked ? snapshot(db,fresh,actor) : forbidden();
}

async function act(ctx: RouteContext, db: D1DatabaseLike, m: Match, actor: string, now: number): Promise<Response> {
  const body = await readJsonBody(ctx.request, { maxBytes: 2048 });
  if (!body.ok) return body.response;
  const b = body.value;
  if (!isPlainObject(b) || typeof b.client_action_id !== "string" || !UUID_PATTERN.test(b.client_action_id) || !Number.isInteger(b.turn) || !Number.isInteger(b.version) || !["pass", "shot", "save"].includes(String(b.kind))) return invalid();
  const keys = b.kind === "pass" ? "client_action_id,kind,turn,version" : "client_action_id,direction,kind,turn,version";
  if (Object.keys(b).sort().join(",") !== keys || (b.kind !== "pass" && !["left", "center", "right"].includes(String(b.direction)))) return invalid();
  const actionId = b.client_action_id;
  const hash = await sha256Hex(JSON.stringify({turn:b.turn, version:b.version, kind:b.kind, direction:b.direction ?? null}));
  const previous = await db.prepare("SELECT request_hash FROM soccer_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(m.match_id, actor, actionId).first<{request_hash:string}>();
  if (previous) return previous.request_hash === hash ? snapshot(db, m, actor) : conflict();
  if (m.status === "playing" && (m.paused_at !== null || now - Math.min(m.last_seen_lo,m.last_seen_hi) > 6 || now >= m.deadline_at || now - m.last_seen_lo > 30 || now - m.last_seen_hi > 30)) {
    await poll(db, m, actor, now);
    return conflict();
  }
  if (m.status !== "playing" || m.turn !== b.turn || m.version !== b.version || now >= m.deadline_at) return conflict();
  const row = await db.prepare("SELECT turn,attacker,shot,save,passed,goal,settled_at FROM soccer_rounds WHERE match_id=? AND turn=?").bind(m.match_id,m.turn).first<Round>();
  if (!row) return conflict();
  const defender = row.attacker === m.account_lo ? m.account_hi : m.account_lo;
  const round: SoccerRound = { turn: row.turn, attacker: row.attacker, defender, passed: !!row.passed, shot: row.shot, save: row.save };
  const action = (b.kind === "pass" ? {kind:"pass"} : {kind:b.kind, direction:b.direction}) as SoccerAction;
  const next = applySoccerAction(round, actor, action);
  if (!next) return conflict();
  const outcome = settleSoccerRound(next, false);
  const scoreLo = m.score_lo + (outcome?.goal && row.attacker === m.account_lo ? 1 : 0);
  const scoreHi = m.score_hi + (outcome?.goal && row.attacker === m.account_hi ? 1 : 0);
  const finished = !!outcome && m.turn === 6;
  const nextTurn = outcome && !finished ? m.turn + 1 : m.turn;
  const nextAttacker = soccerAttacker(nextTurn, m.first_attacker, m.first_attacker === m.account_lo ? m.account_hi : m.account_lo);
  const winner = finished ? scoreLo === scoreHi ? null : scoreLo > scoreHi ? m.account_lo : m.account_hi : null;
  const transitionId = crypto.randomUUID();
  try {
    const result = await db.batch([
      db.prepare(`UPDATE soccer_matches SET version=version+1,last_action_id=?,turn=?,score_lo=?,score_hi=?,status=?,winner_account=?,end_reason=?,deadline_at=?,updated_at=?,last_seen_lo=MAX(last_seen_lo,?),last_seen_hi=MAX(last_seen_hi,?) WHERE match_id=? AND version=? AND turn=? AND status='playing' AND ${activeSql}`)
        .bind(transitionId,nextTurn,scoreLo,scoreHi,finished ? "finished" : "playing",winner,finished ? "completed" : null,outcome && !finished ? now+30 : m.deadline_at,now,actor === m.account_lo ? now : m.last_seen_lo,actor === m.account_hi ? now : m.last_seen_hi,m.match_id,m.version,m.turn),
      db.prepare("INSERT INTO soccer_actions(match_id,client_action_id,actor,turn,kind,request_hash,created_at) SELECT match_id,?,?,?,?,?,? FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=?")
        .bind(actionId,actor,m.turn,b.kind,hash,now,m.match_id,m.version+1,transitionId),
      db.prepare("UPDATE soccer_rounds SET passed=?,shot=?,save=?,goal=?,settled_at=? WHERE match_id=? AND turn=? AND EXISTS (SELECT 1 FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=?)")
        .bind(next.passed ? 1 : 0,next.shot,next.save,outcome ? Number(outcome.goal) : null,outcome ? now : null,m.match_id,m.turn,m.match_id,m.version+1,transitionId),
      db.prepare("INSERT INTO soccer_rounds(match_id,turn,attacker) SELECT match_id,?,? FROM soccer_matches WHERE match_id=? AND version=? AND last_action_id=? AND ?=1")
        .bind(nextTurn,nextAttacker,m.match_id,m.version+1,transitionId,outcome && !finished ? 1 : 0),
    ]);
    if (!changedRows(result[0])) {
      const replay = await db.prepare("SELECT request_hash FROM soccer_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(m.match_id,actor,actionId).first<{request_hash:string}>();
      const current = replay?.request_hash === hash ? await matchFor(db,m.match_id,actor) : null;
      return current && current.relation_status === "active" && !current.blocked ? snapshot(db,current,actor) : conflict();
    }
  } catch { return conflict(); }
  const fresh = await matchFor(db,m.match_id,actor);
  return fresh && fresh.relation_status === "active" && !fresh.blocked ? snapshot(db,fresh,actor) : forbidden();
}
