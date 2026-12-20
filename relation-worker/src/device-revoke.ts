import { authenticate } from "./auth.ts";
import { UUID_PATTERN } from "./contracts.ts";
import { changedRows, nowSeconds } from "./db.ts";
import { errorResponse, json, type RouteContext } from "./http.ts";

export async function revokeDevice(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const deviceId = ctx.params.id ?? "";
  if (!UUID_PATTERN.test(deviceId)) return errorResponse(400, "invalid_format", "Invalid device ID.");
  const db = ctx.env.DB!;
  const result = await db.prepare("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND account_id = ? AND revoked_at IS NULL")
    .bind(nowSeconds(), deviceId, auth.account_id).run();
  if (changedRows(result) !== 1) return errorResponse(404, "device_not_found", "Device not found or already revoked.");
  return json({ device_id: deviceId, revoked: true });
}
