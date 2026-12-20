import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import worker from "../src/index.ts";
import { sha256Hex } from "../src/auth.ts";

test("device revocation is account scoped and prevents future authentication and refresh", async () => {
  const db = new SqliteD1(":memory:");
  try {
    db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
    const a = "a".repeat(64), b = "b".repeat(64), refresh = "c".repeat(64);
    const deviceA = "00000000-0000-4000-8000-000000000001", deviceB = "00000000-0000-4000-8000-000000000002";
    db.db.exec("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES ('a','a','a',1),('b','b','b',1)");
    const insert = db.db.prepare("INSERT INTO devices(device_id,account_id,device_name,platform,app_version,device_token_hash,refresh_token_hash,token_issued_at,created_at) VALUES (?,?,'x','unknown','1',?,?,1,1)");
    insert.run(deviceA, "a", await sha256Hex(a), await sha256Hex(refresh));
    insert.run(deviceB, "b", await sha256Hex(b), "d".repeat(64));
    const env = { DB: db, DISABLE_RATE_LIMIT: "1" };
    const del = (id: string) => worker.fetch(new Request(`http://local/v1/devices/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${a}` } }), env);
    assert.equal((await del(deviceB)).status, 404);
    assert.equal((await del(deviceA)).status, 200);
    assert.equal((await del(deviceA)).status, 401);
    const response = await worker.fetch(new Request("http://local/v1/auth/refresh", { method: "POST", body: JSON.stringify({ refresh_token: refresh }) }), env);
    assert.equal(response.status, 401);
  } finally { db.close(); }
});
