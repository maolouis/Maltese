import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import worker from "../src/index.ts";
import { sha256Hex } from "../src/auth.ts";
import { pairCodeHmac } from "../src/pair-code.ts";

test("pair code is disabled by default, HMAC protected, replaceable and revocable", async () => {
  const db = new SqliteD1(":memory:");
  try {
    db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
    const token = "a".repeat(64);
    db.db.exec("INSERT INTO accounts(account_id, display_name, invite_code_hash, created_at) VALUES ('a','a','hash',1)");
    db.db.prepare("INSERT INTO devices(device_id,account_id,device_name,platform,app_version,device_token_hash,refresh_token_hash,token_issued_at,created_at) VALUES ('device000','a','device','unknown','1',?,?,1,1)").run(await sha256Hex(token), "b".repeat(64));
    const request = (method: string) => new Request("http://local/v1/pairing/code", { method, headers: { authorization: `Bearer ${token}` }, body: "{}" });
    assert.equal((await worker.fetch(request("POST"), { DB: db })).status, 503);
    const secret = "s".repeat(32);
    const env = { DB: db, PAIRING_ENABLED: "1", PAIRING_HMAC_SECRET: secret, DISABLE_RATE_LIMIT: "1" };
    const first = await worker.fetch(request("POST"), env);
    assert.equal(first.status, 200);
    const data = await first.json() as { code: string; expires_at: number };
    assert.match(data.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/);
    assert.equal(db.scalar("SELECT code_hmac FROM pair_codes"), await pairCodeHmac(secret, data.code));
    assert.equal((await worker.fetch(request("POST"), env)).status, 200);
    assert.equal(db.scalar("SELECT count(*) FROM pair_codes WHERE revoked_at IS NULL"), 1);
    assert.equal((await worker.fetch(request("DELETE"), env)).status, 200);
    assert.equal(db.scalar("SELECT count(*) FROM pair_codes WHERE revoked_at IS NULL"), 0);
  } finally { db.close(); }
});
