import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  jsonHeaders,
  pairAccounts,
  readJson,
  registerAccount,
  startTestServer,
} from "./support/server-harness.ts";

test("重建/重启持久化：同一 SQLite 文件再次启动后数据仍在", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-restart-"));
  const dbPath = path.join(dir, "relation.sqlite");

  let relationId = "";
  let accountA: Awaited<ReturnType<typeof registerAccount>> | null = null;

  const first = await startTestServer({
    dbPath,
    keepFilesOnClose: true,
    envOverrides: { DISABLE_RATE_LIMIT: "1" },
  });
  try {
    accountA = await registerAccount(first, "甲设备");
    const b = await registerAccount(first, "乙设备");
    const paired = await pairAccounts(first, accountA, b);
    const list = await first.fetch("/v1/relations", {
      headers: jsonHeaders(accountA.device_token),
    });
    assert.equal(list.status, 200);
    const relations = await readJson<Array<{ relation_id: string }>>(list);
    assert.equal(relations.length, 1);
    relationId = relations[0]?.relation_id ?? "";
    assert.match(relationId, /^[0-9a-f-]{36}$/);
    assert.equal(relationId, paired.relation_id);
    assert.equal(first.db.countTables(), 23);
    assert.equal(first.db.userVersion(), 4);
  } finally {
    await first.close();
  }

  const second = await startTestServer({
    dbPath,
    keepFilesOnClose: true,
    envOverrides: { DISABLE_RATE_LIMIT: "1" },
  });
  try {
    const ready = await second.fetch("/readyz");
    assert.equal(ready.status, 200);
    assert.equal((await readJson<{ db: string }>(ready)).db, "ok");
    assert.equal(second.db.countTables(), 23);
    assert.equal(second.db.userVersion(), 4);

    assert.ok(accountA);
    const list = await second.fetch("/v1/relations", {
      headers: jsonHeaders(accountA.device_token),
    });
    assert.equal(list.status, 200);
    const relations = await readJson<Array<{ relation_id: string }>>(list);
    assert.equal(relations.length, 1);
    assert.equal(relations[0]?.relation_id, relationId);

    const accounts = Number(second.db.scalar<number>("SELECT COUNT(*) FROM accounts"));
    assert.equal(accounts, 2);
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
