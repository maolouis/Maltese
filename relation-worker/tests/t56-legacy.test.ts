import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import { fileURLToPath } from "node:url";

test("legacy relation write endpoints and non-bootstrap registration require upgrade", async () => {
  const db = new SqliteD1(":memory:");
  try {
    db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
    db.db.exec("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES ('existing','existing','old',1)");
    const env = { DB: db, DISABLE_RATE_LIMIT: "1" };
    for (const path of ["/v1/relations/invite", "/v1/relations/accept"]) {
      const response = await worker.fetch(new Request(`http://local${path}`, { method: "POST" }), env);
      assert.equal(response.status, 426);
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, "upgrade_required");
    }
    const response = await worker.fetch(new Request("http://local/v1/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite_code: "12345678", device_name: "device" }),
    }), env);
    assert.equal(response.status, 426);
    assert.equal(db.scalar("SELECT count(*) FROM relations"), 0);
    assert.equal(db.scalar("SELECT count(*) FROM accounts"), 1);
  } finally { db.close(); }
});
