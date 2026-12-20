import { authenticate } from "./auth.ts";
import { UUID_PATTERN } from "./contracts.ts";
import { nowSeconds } from "./db.ts";
import { errorResponse, json, type RouteContext } from "./http.ts";

/** A directional block independently revokes the relation and terminates pending work. */
export async function blockAccount(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const peer = ctx.params.id ?? "";
  if (!UUID_PATTERN.test(peer) || peer === auth.account_id) return errorResponse(400, "invalid_account", "Invalid account.");
  const db = ctx.env.DB!;
  const exists = await db.prepare("SELECT 1 AS found FROM accounts WHERE account_id = ? AND status = 'active'").bind(peer).first();
  if (!exists) return errorResponse(404, "account_not_found", "Account not found.");
  const [lo, hi] = [auth.account_id, peer].sort();
  const now = nowSeconds();
  try {
    await db.batch([
      db.prepare("UPDATE soccer_matches SET status='aborted', end_reason='blocked', updated_at=? WHERE status='playing' AND relation_id IN (SELECT relation_id FROM relations WHERE account_lo=? AND account_hi=?)").bind(now, lo, hi),
      db.prepare("UPDATE soccer_invitations SET state='aborted',version=version+1,updated_at=? WHERE state='pending' AND relation_id IN (SELECT relation_id FROM relations WHERE account_lo=? AND account_hi=?)").bind(now, lo, hi),
      db.prepare("INSERT OR IGNORE INTO blocks(blocker_account, blocked_account, created_at) VALUES (?, ?, ?)").bind(auth.account_id, peer, now),
      db.prepare("UPDATE pair_candidates SET state='blocked', updated_at=? WHERE account_lo=? AND account_hi=? AND state IN ('waiting_reciprocal','awaiting_confirmations')").bind(now, lo, hi),
      // 已 active 的历史候选同样落终态：否则 UI 会一边显示「已配对」一边显示「已解绑」。
      db.prepare("UPDATE pair_candidates SET state='blocked', updated_at=? WHERE account_lo=? AND account_hi=? AND state='active'").bind(now, lo, hi),
      db.prepare("UPDATE rtc_signals SET consumed_at=? WHERE consumed_at IS NULL AND session_id IN (SELECT s.session_id FROM rtc_sessions s JOIN relations r ON r.relation_id=s.relation_id WHERE r.account_lo=? AND r.account_hi=?)").bind(now, lo, hi),
      db.prepare("UPDATE rtc_sessions SET state='closed', closed_at=? WHERE closed_at IS NULL AND relation_id IN (SELECT relation_id FROM relations WHERE account_lo=? AND account_hi=?)").bind(now, lo, hi),
      db.prepare("UPDATE relations SET status='revoked', updated_at=? WHERE account_lo=? AND account_hi=? AND status='active'").bind(now, lo, hi),
    ]);
  } catch {
    return errorResponse(503, "block_unavailable", "Could not block this account.");
  }
  return json({ blocked: true });
}
