import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import { consumeRateLimit, rateLimited } from "../src/durable-rate-limit.ts";

test("rate limits survive database reopen and return Retry-After", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "t56-rate-"));
  const dbPath = path.join(dir, "rate.sqlite");
  let db = new SqliteD1(dbPath);
  try {
    db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
    for (let i = 0; i < 5; i++) assert.equal((await consumeRateLimit(db, "test", 5, 600, 100)).ok, true);
    db.close();
    db = new SqliteD1(dbPath);
    const result = await consumeRateLimit(db, "test", 5, 600, 101);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("expected limit");
    const response = rateLimited(result.retryAfter);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "599");
    assert.equal((await consumeRateLimit(db, "test", 5, 600, 700)).ok, true);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
