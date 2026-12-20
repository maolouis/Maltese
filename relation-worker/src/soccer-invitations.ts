import { sha256Hex } from "./auth.ts";
import { UUID_PATTERN, isPlainObject } from "./contracts.ts";
import { changedRows, type D1DatabaseLike } from "./db.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

type Op = "create" | "active" | "get" | "accept" | "reject" | "cancel";
interface Invite { match_id: string; relation_id: string; inviter: string; state: string; version: number; expires_at: number }
const denied = () => errorResponse(403, "forbidden", "Active relationship required.");
const conflict = () => errorResponse(409, "conflict", "Invitation state or request conflicts.");
const invalid = () => errorResponse(400, "invalid_body", "Invalid invitation request.");
const allowed = `EXISTS(SELECT 1 FROM relations r WHERE r.relation_id=soccer_invitations.relation_id AND r.status='active' AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo)))`;
const response = (i: Invite) => json({match_id:i.match_id,relation_id:i.relation_id,inviter_account:i.inviter,status:i.state,turn:1,version:i.version,score_lo:0,score_hi:0,deadline_at:i.expires_at,paused_at:null,winner_account:null,end_reason:i.state === "pending" ? null : i.state,rounds:[]});

async function expire(db: D1DatabaseLike, relation: string, now: number) {
  await db.batch([db.prepare("UPDATE soccer_invitations SET state='expired',version=version+1,updated_at=? WHERE relation_id=? AND state='pending' AND expires_at<=?").bind(now,relation,now)]);
}
async function visible(db: D1DatabaseLike, id: string, actor: string) {
  return db.prepare("SELECT i.* FROM soccer_invitations i JOIN relations r ON r.relation_id=i.relation_id WHERE i.match_id=? AND (r.account_lo=? OR r.account_hi=?) AND r.status='active' AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo))").bind(id,actor,actor).first<Invite>();
}

/** Response, or match id to delegate to the authoritative match handler. */
export async function invitationRoute(ctx: RouteContext, db: D1DatabaseLike, actor: string, now: number, op: Op, id: string): Promise<Response | string | null> {
  let relationId = "";
  let actionId = "";
  let version = 0;
  let hash = "";
  if (op === "create" || op === "accept" || op === "reject" || op === "cancel") {
    const body = await readJsonBody(ctx.request, {maxBytes:2048});
    if (!body.ok) return body.response;
    const b = body.value;
    if (!isPlainObject(b) || typeof b.client_action_id !== "string" || !UUID_PATTERN.test(b.client_action_id)) return invalid();
    actionId = b.client_action_id;
    if (op === "create") {
      if (Object.keys(b).sort().join(",") !== "client_action_id,relation_id" || typeof b.relation_id !== "string" || !UUID_PATTERN.test(b.relation_id)) return invalid();
      relationId = b.relation_id;
      hash = await sha256Hex(JSON.stringify({relation_id:relationId}));
    } else {
      if (Object.keys(b).sort().join(",") !== "client_action_id,version" || !Number.isInteger(b.version)) return invalid();
      version = b.version as number;
      hash = await sha256Hex(JSON.stringify({kind:op,version}));
    }
  }
  if (op === "active") relationId = ctx.url.searchParams.get("relation_id") ?? "";
  if (op === "create" || op === "active") {
    if (!UUID_PATTERN.test(relationId)) return invalid();
    const relation = await db.prepare("SELECT 1 FROM relations WHERE relation_id=? AND status='active' AND (account_lo=? OR account_hi=?) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_account=relations.account_lo AND b.blocked_account=relations.account_hi) OR (b.blocker_account=relations.account_hi AND b.blocked_account=relations.account_lo))").bind(relationId,actor,actor).first();
    if (!relation) return denied();
    await expire(db,relationId,now);
    if (op === "active") {
      const invite = await db.prepare("SELECT match_id FROM soccer_invitations WHERE relation_id=? AND state='pending'").bind(relationId).first<{match_id:string}>();
      if (!invite) return null;
      const current = await visible(db,invite.match_id,actor);
      return current?.state === "accepted" ? current.match_id : current ? response(current) : denied();
    }
    const previous = await db.prepare("SELECT match_id,request_hash FROM soccer_invitation_actions WHERE actor=? AND client_action_id=? AND kind='create'").bind(actor,actionId).first<{match_id:string;request_hash:string}>();
    if (previous) {
      if (previous.request_hash !== hash) return conflict();
      id = previous.match_id;
    } else {
      id = crypto.randomUUID();
      try {
        const result = await db.batch([
          db.prepare(`INSERT INTO soccer_invitations(match_id,relation_id,inviter,state,expires_at,created_at,updated_at) SELECT ?,r.relation_id,?,'pending',?,?,? FROM relations r WHERE r.relation_id=? AND r.status='active' AND (r.account_lo=? OR r.account_hi=?) AND NOT EXISTS(SELECT 1 FROM soccer_matches m WHERE m.relation_id=r.relation_id AND m.status='playing') AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_account=r.account_lo AND b.blocked_account=r.account_hi) OR (b.blocker_account=r.account_hi AND b.blocked_account=r.account_lo))`).bind(id,actor,now+30,now,now,relationId,actor,actor),
          db.prepare("INSERT INTO soccer_invitation_actions(match_id,actor,client_action_id,kind,request_hash) SELECT match_id,?,?,'create',? FROM soccer_invitations WHERE match_id=?").bind(actor,actionId,hash,id),
        ]);
        if (!changedRows(result[0])) return conflict();
      } catch {
        const replay = await db.prepare("SELECT match_id,request_hash FROM soccer_invitation_actions WHERE actor=? AND client_action_id=? AND kind='create'").bind(actor,actionId).first<{match_id:string;request_hash:string}>();
        if (!replay || replay.request_hash !== hash) return conflict();
        id = replay.match_id;
      }
    }
  }
  if (!UUID_PATTERN.test(id)) return invalid();
  let invite = await visible(db,id,actor);
  if (!invite) return op === "get" ? null : denied();
  await expire(db,invite.relation_id,now);
  invite = await visible(db,id,actor);
  if (!invite) return denied();
  if (op === "create" || op === "get") return invite.state === "accepted" ? id : response(invite);
  const prior = await db.prepare("SELECT request_hash FROM soccer_invitation_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(id,actor,actionId).first<{request_hash:string}>();
  if (prior) return prior.request_hash === hash ? (invite.state === "accepted" ? id : response(invite)) : conflict();
  if ((op === "cancel" && invite.inviter !== actor) || ((op === "accept" || op === "reject") && invite.inviter === actor)) return denied();
  if (invite.state !== "pending" || invite.version !== version || invite.expires_at <= now) return conflict();
  const transition = crypto.randomUUID();
  const state = op === "accept" ? "accepted" : op === "reject" ? "rejected" : "cancelled";
  try {
    const result = await db.batch([
      db.prepare(`UPDATE soccer_invitations SET state=?,version=version+1,last_action_id=?,updated_at=? WHERE match_id=? AND state='pending' AND version=? AND expires_at>? AND ${allowed}`).bind(state,transition,now,id,version,now),
      db.prepare("INSERT INTO soccer_invitation_actions(match_id,actor,client_action_id,kind,request_hash) SELECT match_id,?,?,?,? FROM soccer_invitations WHERE match_id=? AND last_action_id=?").bind(actor,actionId,op,hash,id,transition),
      db.prepare("INSERT INTO soccer_matches(match_id,relation_id,first_attacker,status,version,deadline_at,last_seen_lo,last_seen_hi,created_at,updated_at) SELECT match_id,relation_id,inviter,'playing',version,?,?,?,?,? FROM soccer_invitations WHERE match_id=? AND state='accepted' AND last_action_id=? AND ?='accept'").bind(now+30,now,now,now,now,id,transition,op),
      db.prepare("INSERT INTO soccer_rounds(match_id,turn,attacker) SELECT match_id,1,first_attacker FROM soccer_matches WHERE match_id=? AND ?='accept' AND EXISTS(SELECT 1 FROM soccer_invitations WHERE match_id=? AND last_action_id=?)").bind(id,op,id,transition),
    ]);
    if (!changedRows(result[0])) {
      const replay = await db.prepare("SELECT request_hash FROM soccer_invitation_actions WHERE match_id=? AND actor=? AND client_action_id=?").bind(id,actor,actionId).first<{request_hash:string}>();
      if (!replay || replay.request_hash !== hash) return conflict();
    }
  } catch { return conflict(); }
  const fresh = await visible(db,id,actor);
  return fresh?.state === "accepted" ? id : fresh ? response(fresh) : denied();
}
