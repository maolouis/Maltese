import { authenticate } from "./auth.ts";
import { changedRows, nowSeconds } from "./db.ts";
import { consumeRateLimit, rateLimited } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const TTL = 600;

export async function pairCodeHmac(secret: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomPairCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join("");
}

export async function pairCodeRoute(ctx: RouteContext): Promise<Response> {
  if (ctx.env.PAIRING_ENABLED !== "1") return errorResponse(503, "pairing_disabled", "Pairing is not enabled.");
  const secret = ctx.env.PAIRING_HMAC_SECRET;
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) return errorResponse(503, "invalid_configuration", "Pairing is not configured.");
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB!;
  const body = await readJsonBody(ctx.request, { allowEmpty: true });
  if (!body.ok) return body.response;
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value) || Object.keys(body.value).length !== 0) return errorResponse(400, "invalid_body", "Expected an empty object.");
  const now = nowSeconds();
  if (ctx.request.method === "DELETE") {
    await db.prepare("UPDATE pair_codes SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(now, auth.account_id).run();
    return json({ revoked: true });
  }
  if (ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const limit = await consumeRateLimit(db, `pair-code:${auth.account_id}`, 5, 600, now);
    if (!limit.ok) return rateLimited(limit.retryAfter);
  }
  const code = randomPairCode();
  const codeId = crypto.randomUUID();
  const hash = await pairCodeHmac(secret, code);
  try {
    const results = await db.batch([
      db.prepare("UPDATE pair_codes SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(now, auth.account_id),
      db.prepare("INSERT INTO pair_codes(code_id, account_id, code_hmac, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").bind(codeId, auth.account_id, hash, now, now + TTL),
    ]);
    if (changedRows(results[1]) !== 1) throw new Error("insert failed");
  } catch {
    return errorResponse(503, "pair_code_unavailable", "Could not create a pairing code.");
  }
  return json({ code, expires_at: now + TTL });
}
