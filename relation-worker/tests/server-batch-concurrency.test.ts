/**
 * P1-1 回归：`SqliteD1.batch()` 的 `BEGIN IMMEDIATE → COMMIT` 之间零 `await`。
 *
 * 覆盖：
 *   - batch 在返回 Promise 之前就已同步提交（旧实现会在这里让出一次微任务）；
 *   - 两条 batch 同时发起时不会事务嵌套报错、也不会互相回滚（旧实现会）；
 *   - 非本适配器语句在开事务之前被拒绝，不留半开事务；
 *   - 真实 HTTP 并发：并发注册 + 并发 /readyz，不出现半提交或 500。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { SqliteD1 } from "../server/sqlite-d1.ts";
import type { D1PreparedStatementLike } from "../src/db.ts";
import {
  BOOTSTRAP_INVITE_CODE,
  MIGRATIONS_DIR,
  createInvite,
  jsonHeaders,
  registerAccount,
  startTestServer,
} from "./support/server-harness.ts";

async function openDb(): Promise<{ db: SqliteD1; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-batch-"));
  const db = new SqliteD1(path.join(dir, "relation.sqlite"));
  db.migrate(MIGRATIONS_DIR);
  return { db, dir };
}

function closeDb(db: SqliteD1, dir: string): void {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

/** `invite_code_hash` 在 schema 里 UNIQUE：每个测试行用不同的 64 位 hex。 */
function accountInsert(db: SqliteD1, index: number): D1PreparedStatementLike {
  const accountId = `acct-${index.toString().padStart(2, "0")}`;
  const inviteHash = index.toString(16).padStart(2, "0").repeat(32);
  return db
    .prepare(
      `INSERT INTO accounts
         (account_id, display_name, invite_code_hash, recovery_code_hash, status, created_at, revoked_at)
       VALUES (?, '并发甲', ?, NULL, 'active', 100, NULL)`,
    )
    .bind(accountId, inviteHash);
}

test("batch 在返回 Promise 前已同步提交：事务窗口内没有 await", async () => {
  const { db, dir } = await openDb();
  try {
    const pending = db.batch([accountInsert(db, 1), accountInsert(db, 2)]);
    // 关键断言：如果事务里存在 await，此处读到的计数会是 0 或 1（尚未提交）。
    assert.equal(db.scalar<number>("SELECT COUNT(*) FROM accounts"), 2);
    const results = await pending;
    assert.equal(results.length, 2);
    assert.deepEqual(
      results.map((result) => result.changes),
      [1, 1],
    );
  } finally {
    closeDb(db, dir);
  }
});

test("两条 batch 同时发起：不报事务嵌套，也不互相回滚", async () => {
  const { db, dir } = await openDb();
  try {
    // 旧实现：first 在第一条语句后 await 让出，second 的 BEGIN IMMEDIATE 报
    // `cannot start a transaction within a transaction`，其 ROLLBACK 还会把
    // first 正在进行的事务一起回滚。新实现两批都在同步窗口里完成。
    const first = db.batch([accountInsert(db, 3), accountInsert(db, 4)]);
    const second = db.batch([accountInsert(db, 5)]);
    const [firstResults, secondResults] = await Promise.all([first, second]);
    assert.equal(firstResults.length, 2);
    assert.equal(secondResults.length, 1);
    assert.equal(db.scalar<number>("SELECT COUNT(*) FROM accounts"), 3);
    for (const accountId of ["acct-03", "acct-04", "acct-05"]) {
      assert.equal(
        db.scalar<number>("SELECT COUNT(*) FROM accounts WHERE account_id = ?", accountId),
        1,
        `${accountId} 应完整落库`,
      );
    }
  } finally {
    closeDb(db, dir);
  }
});

test("batch 拒绝非本适配器语句：开事务之前抛出，不污染连接状态", async () => {
  const { db, dir } = await openDb();
  try {
    const foreign = {
      bind: () => foreign,
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ success: true, changes: 1 }),
    } as unknown as D1PreparedStatementLike;

    await assert.rejects(db.batch([foreign]), /只接受本适配器/);
    assert.equal(db.scalar<number>("SELECT COUNT(*) FROM accounts"), 0);

    // 拒绝发生在 BEGIN 之前：紧接着的 batch 与探针都应正常。
    await db.batch([accountInsert(db, 6)]);
    assert.equal(db.scalar<number>("SELECT COUNT(*) FROM accounts"), 1);
    assert.equal(db.readyProbe().ok, true);
  } finally {
    closeDb(db, dir);
  }
});

test("真实并发：5 路注册 + 5 路 /readyz 不撕裂、不出现 500", async (t) => {
  const server = await startTestServer({ envOverrides: { DISABLE_RATE_LIMIT: "1" } });
  t.after(() => server.close());

  const owner = await registerAccount(server, BOOTSTRAP_INVITE_CODE, "甲设备");
  const invites: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    invites.push((await createInvite(server, owner)).code);
  }

  const requests: Promise<Response>[] = [];
  for (let index = 0; index < invites.length; index += 1) {
    requests.push(
      server.fetch("/v1/auth/register", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ invite_code: invites[index], device_name: `并发设备 ${index}` }),
      }),
    );
    requests.push(server.fetch("/readyz"));
  }

  const responses = await Promise.all(requests);
  const statuses = responses.map((response) => response.status);
  for (const response of responses) {
    await response.arrayBuffer();
  }
  assert.deepEqual(statuses, new Array(responses.length).fill(200));

  const logs = server.logs.join("\n");
  assert.equal(
    logs.includes("cannot start a transaction within a transaction"),
    false,
    "日志不应出现事务嵌套错误",
  );
  assert.equal(logs.includes('"status":500'), false, "并发注册不应出现 500");

  assert.equal(server.db.scalar<number>("SELECT COUNT(*) FROM accounts"), 6);
  assert.equal(server.db.scalar<number>("SELECT COUNT(*) FROM devices"), 6);
  assert.equal(server.db.scalar<number>("SELECT COUNT(*) FROM relations"), 5);
  assert.equal(
    server.db.scalar<number>("SELECT COUNT(*) FROM relation_invites WHERE used_at IS NULL"),
    0,
    "邀请码必须全部原子置为已用",
  );
  assert.equal(server.db.countTables(), 8);
});
