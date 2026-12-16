import { sha256Hex } from "./auth.ts";
import { UUID_PATTERN } from "./contracts.ts";
import { changedRows, nowSeconds } from "./db.ts";
import { consumeRateLimit, rateLimited, requestIp } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

async function authorized(request: Request, configured: string | undefined): Promise<boolean> {
  if (!configured || !/^[a-f0-9]{64}$/.test(configured)) return false;
  const value = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!value) return false;
  const [a, b] = await Promise.all([sha256Hex(value), sha256Hex(configured)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export async function reviewReports(ctx: RouteContext): Promise<Response> {
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "Database unavailable.");
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const rate = await consumeRateLimit(db, `report-admin:${await sha256Hex(requestIp(ctx.request))}`, 30, 600);
    if (!rate.ok) return rateLimited(rate.retryAfter);
  }
  if (!(await authorized(ctx.request, ctx.env.REPORT_ADMIN_TOKEN))) return errorResponse(401, "unauthorized", "Unauthorized.");
  const now = nowSeconds();
  if (ctx.request.method === "GET") {
    const rows = await db.prepare("SELECT report_id, reporter_account, reported_account, reason, evidence_json, status, created_at, updated_at FROM reports ORDER BY created_at DESC LIMIT 100").all();
    await db.prepare("INSERT INTO report_audit(audit_id, report_id, action, created_at) VALUES (?, NULL, 'list', ?)").bind(crypto.randomUUID(), now).run();
    return json({ reports: rows.results });
  }
  const parsed = await readJsonBody(ctx.request);
  if (!parsed.ok) return parsed.response;
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) return errorResponse(400,"invalid_body","Invalid review.");
  const body=parsed.value as Record<string,unknown>;
  if (Object.keys(body).some(k=>k!=="status") || typeof body.status !== "string" || !["reviewing","resolved","dismissed"].includes(body.status) || !UUID_PATTERN.test(ctx.params.id ?? "")) return errorResponse(400,"invalid_body","Invalid review.");
  const id = ctx.params.id!;
  const results = await db.batch([
    db.prepare("UPDATE reports SET status=?, updated_at=? WHERE report_id=?").bind(body.status,now,id),
    db.prepare("INSERT INTO report_audit(audit_id,report_id,action,created_at) SELECT ?,report_id,?,? FROM reports WHERE report_id=?").bind(crypto.randomUUID(),body.status,now,id),
  ]);
  if (changedRows(results[0]) !== 1) return errorResponse(404,"report_not_found","Report not found.");
  return json({ report_id:id,status:body.status });
}
