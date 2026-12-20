import { consumeRateLimit, rateLimited } from "./durable-rate-limit.ts";
import type { D1DatabaseLike, Env } from "./db.ts";
import { UUID_PATTERN, isPlainObject } from "./contracts.ts";

// Separate per-account windows: two-second polling uses at most 30/minute.
// Retries have their own bounded bucket so they cannot consume fresh actions.
export const SOCCER_LIMITS = Object.freeze({ query: 60, invitation: 30, action: 60, replay: 120, windowSeconds: 60 });

async function smallBody(request: Request): Promise<string | null> {
  const reader = request.clone().body?.getReader();
  if (!reader) return null;
  let total = 0;
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    total += chunk.value.byteLength;
    if (total > 2048) { void reader.cancel(); return null; }
    text += decoder.decode(chunk.value, {stream:true});
  }
}

export async function limitSoccer(db: D1DatabaseLike, env: Env, request: Request, actor: string, operation: string, matchId: string, now: number): Promise<Response | null> {
  if (env.DISABLE_RATE_LIMIT === "1") return null;
  let bucket: "query" | "invitation" | "action" | "replay" = operation === "get" || operation === "active" ? "query" : operation === "act" || operation === "resign" ? "action" : "invitation";
  if (bucket !== "query") {
    // Inspect a clone only; the handler still validates the original body and hash.
    const length = request.headers.get("content-length");
    if (length === null || Number(length) <= 2048) {
      const text = await smallBody(request);
      let body: unknown = null;
      if (text !== null) {
        try { body = JSON.parse(text); } catch { /* Handler reports invalid JSON. */ }
      }
      if (isPlainObject(body) && typeof body.client_action_id === "string" && UUID_PATTERN.test(body.client_action_id)) {
        const key = body.client_action_id;
        const prior = operation === "create"
          ? await db.prepare("SELECT 1 FROM soccer_invitation_actions WHERE actor=? AND client_action_id=? AND kind='create'").bind(actor,key).first()
          : await db.prepare("SELECT 1 FROM soccer_invitation_actions WHERE match_id=? AND actor=? AND client_action_id=? UNION ALL SELECT 1 FROM soccer_actions WHERE match_id=? AND actor=? AND client_action_id=? LIMIT 1").bind(matchId,actor,key,matchId,actor,key).first();
        if (prior) bucket = "replay";
      }
    }
  }
  const result = await consumeRateLimit(db,`soccer:${bucket}:${actor}`,SOCCER_LIMITS[bucket],SOCCER_LIMITS.windowSeconds,now);
  return result.ok ? null : rateLimited(result.retryAfter);
}
