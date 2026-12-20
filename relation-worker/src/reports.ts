import { authenticate } from "./auth.ts";
import { UUID_PATTERN } from "./contracts.ts";
import { nowSeconds } from "./db.ts";
import { consumeRateLimit, rateLimited } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

const REASONS = new Set(["harassment", "spam", "impersonation", "other"]);

/** Keep only a category and server-derived relationship evidence, never message content. */
export async function submitReport(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const parsed = await readJsonBody(ctx.request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse(400, "invalid_body", "Invalid report.");
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "account_id" && key !== "reason") || typeof input.account_id !== "string" || !UUID_PATTERN.test(input.account_id) || input.account_id === auth.account_id || typeof input.reason !== "string" || !REASONS.has(input.reason)) return errorResponse(400, "invalid_body", "Invalid report.");
  const db = ctx.env.DB!;
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const rate = await consumeRateLimit(db, `report:${auth.account_id}`, 10, 86400);
    if (!rate.ok) return rateLimited(rate.retryAfter);
  }
  const [lo, hi] = [auth.account_id, input.account_id].sort();
  const relation = await db.prepare("SELECT relation_id, status FROM relations WHERE account_lo=? AND account_hi=?").bind(lo, hi).first<{ relation_id: string; status: string }>();
  const candidate = await db.prepare("SELECT candidate_id, state FROM pair_candidates WHERE account_lo=? AND account_hi=? ORDER BY created_at DESC LIMIT 1").bind(lo, hi).first<{ candidate_id: string; state: string }>();
  if (!relation && !candidate) return errorResponse(403, "report_unavailable", "No reportable interaction.");
  const now = nowSeconds();
  const reportId = crypto.randomUUID();
  await db.prepare("INSERT INTO reports(report_id,reporter_account,reported_account,reason,evidence_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(reportId, auth.account_id, input.account_id, input.reason, JSON.stringify({ relation, candidate }), now, now).run();
  return json({ report_id: reportId }, 201);
}
