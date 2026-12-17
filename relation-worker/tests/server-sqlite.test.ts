import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SqliteD1 } from "../server/sqlite-d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = path.join(root, "migrations");

function withTempDb(run: (dbPath: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-sqlite-"));
  try {
    run(path.join(dir, "relation.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("迁移幂等：新库 18 表 + user_version=3 + WAL；重启后数据保留", () => {
  withTempDb((dbPath) => {
    const db = new SqliteD1(dbPath);
    const first = db.migrate(migrationsDir);
    assert.equal(first.applied, true);
    assert.equal(first.to, 3);
    assert.equal(db.userVersion(), 3);
    assert.equal(db.countTables(), 21);
    assert.equal(db.journalMode, "wal");
    assert.equal(db.readyProbe().ok, true);

    const second = db.migrate(migrationsDir);
    assert.equal(second.applied, false);
    assert.equal(second.from, 3);
    assert.equal(db.countTables(), 21);

    db.prepare(
      `INSERT INTO accounts (account_id, display_name, invite_code_hash, recovery_code_hash, status, created_at, revoked_at)
       VALUES (?, '甲', ?, NULL, 'active', ?, NULL)`,
    )
      .bind("account-1", "a".repeat(64), 100)
      .run();
    db.close();

    const reopened = new SqliteD1(dbPath);
    assert.equal(reopened.userVersion(), 3);
    assert.equal(reopened.countTables(), 21);
    assert.equal(reopened.scalar<number>("SELECT COUNT(*) FROM accounts"), 1);
    assert.equal(reopened.hasTable("accounts"), true);
    reopened.close();
  });
});

test("旧库已有 accounts 但 user_version=0：保留旧表并迁移到 v2", () => {
  withTempDb((dbPath) => {
    const db = new SqliteD1(dbPath);
    db.db.exec(readFileSync(path.join(migrationsDir, "0001_init.sql"), "utf8"));
    assert.equal(db.userVersion(), 0);
    assert.equal(db.countTables(), 8);
    const result = db.migrate(migrationsDir);
    assert.equal(result.applied, true);
    assert.equal(result.stampedExisting, true);
    assert.equal(db.userVersion(), 3);
    assert.equal(db.countTables(), 21);
    db.close();
  });
});

test("拒绝 user_version > 3、缺 accounts 的伪 v1 库", () => {
  withTempDb((dbPath) => {
    const future = new SqliteD1(dbPath);
    future.db.exec("PRAGMA user_version = 4;");
    assert.throws(() => future.migrate(migrationsDir), /高于/);
    future.close();
  });

  withTempDb((dbPath) => {
    const broken = new SqliteD1(dbPath);
    broken.db.exec("PRAGMA user_version = 1;");
    assert.throws(() => broken.migrate(migrationsDir), /缺少 accounts/);
    broken.close();
  });
});

test("batch 原子性：第二条违反唯一约束时整批回滚", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-sqlite-"));
  const db = new SqliteD1(path.join(dir, "relation.sqlite"));
  db.migrate(migrationsDir);
  try {
    const insert = (hash: string) =>
      db
        .prepare(
          `INSERT INTO accounts (account_id, display_name, invite_code_hash, recovery_code_hash, status, created_at, revoked_at)
           VALUES ('same-account', '甲', ?, NULL, 'active', 100, NULL)`,
        )
        .bind(hash);
    await assert.rejects(
      db.batch([insert("b".repeat(64)), insert("c".repeat(64))]),
      /UNIQUE|constraint/i,
    );
    assert.equal(db.scalar<number>("SELECT COUNT(*) FROM accounts"), 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("foreign_keys 生效：孤立的 device 行被拒绝", () => {
  withTempDb((dbPath) => {
    const db = new SqliteD1(dbPath);
    db.migrate(migrationsDir);
    assert.throws(
      () =>
        db.db.exec(
          `INSERT INTO devices (device_id, account_id, device_name, platform, app_version,
             device_token_hash, refresh_token_hash, token_issued_at, revoked_at, created_at, last_seen_at)
           VALUES ('device-1', 'missing-account', '甲', 'windows', '2.0.9',
             '${"d".repeat(64)}', '${"e".repeat(64)}', 100, NULL, 100, NULL)`,
        ),
      /FOREIGN KEY|constraint/i,
    );
    db.close();
  });
});

test("readyProbe 在库关闭后返回 503 语义", () => {
  withTempDb((dbPath) => {
    const db = new SqliteD1(dbPath);
    db.migrate(migrationsDir);
    assert.equal(db.readyProbe().ok, true);
    db.close();
    const probe = db.readyProbe();
    assert.equal(probe.ok, false);
  });
});
