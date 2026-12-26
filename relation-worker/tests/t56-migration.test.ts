import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";

const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));

test("v2 to v4 retains existing accounts and relationships and is repeatable", () => {
  const db = new SqliteD1(":memory:");
  try {
    db.db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
    db.db.exec(readFileSync(new URL("../migrations/0002_pairing.sql", import.meta.url), "utf8"));
    db.db.exec("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES ('a','a','a',1),('b','b','b',1); INSERT INTO relations VALUES ('r','a','b','a','active',1,1); PRAGMA user_version = 2;");
    assert.deepEqual(db.migrate(migrations), { from: 2, to: 5, applied: true, stampedExisting: false });
    assert.equal(db.scalar("SELECT count(*) FROM relations WHERE relation_id='r' AND status='active'"), 1);
    assert.equal(db.scalar("SELECT count(*) FROM active_partners"), 2);
    assert.equal(db.migrate(migrations).applied, false);
    db.db.exec(readFileSync(new URL("../migrations/0003_soccer.sql", import.meta.url), "utf8"));
  } finally { db.close(); }
});

test("v2 upgrade preserves legacy conflicts and tracks occupancy until the last unbind", () => {
  const db = new SqliteD1(":memory:");
  try {
    db.db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
    for (const id of ["a", "b", "c", "d"]) {
      db.db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES (?, ?, ?, 1)").run(id, id, id);
    }
    db.db.exec("INSERT INTO relations VALUES ('r1','a','b','a','active',1,1),('r2','a','c','a','active',1,1),('r3','b','d','b','revoked',1,1); PRAGMA user_version = 1;");
    assert.equal(db.migrate(migrations).to, 5);
    assert.equal(db.migrate(migrations).applied, false);
    db.db.exec(readFileSync(new URL("../migrations/0002_pairing.sql", import.meta.url), "utf8"));
    assert.equal(db.scalar("SELECT count(*) FROM relations"), 3);
    assert.equal(db.scalar("SELECT count(*) FROM active_partners"), 3);
    assert.throws(() => db.db.exec("INSERT INTO relations VALUES ('r4','a','d','a','active',2,2)"), /active_partner_conflict/);
    db.db.exec("UPDATE relations SET status='revoked' WHERE relation_id='r1'");
    assert.equal(db.scalar("SELECT count(*) FROM active_partners WHERE account_id='a'"), 1);
    assert.throws(() => db.db.exec("INSERT INTO relations VALUES ('r4','a','d','a','active',2,2)"), /active_partner_conflict/);
    db.db.exec("UPDATE relations SET status='revoked' WHERE relation_id='r2'");
    db.db.exec("INSERT INTO relations VALUES ('r4','a','d','a','active',2,2)");
    assert.equal(db.scalar("SELECT count(*) FROM active_partners"), 2);
  } finally { db.close(); }
});

test("v2 empty database migration is repeatable and refuses future schema", () => {
  const db = new SqliteD1(":memory:");
  try {
    assert.equal(db.migrate(migrations).to, 5);
    assert.equal(db.migrate(migrations).applied, false);
    db.db.exec("PRAGMA user_version = 6");
    assert.throws(() => db.migrate(migrations), /高于/);
  } finally { db.close(); }
});

test("v3 soccer records survive the invitation migration", () => {
  const db = new SqliteD1(":memory:");
  try {
    for (const file of ["0001_init.sql","0002_pairing.sql","0003_soccer.sql"]) db.db.exec(readFileSync(new URL(`../migrations/${file}`,import.meta.url),"utf8"));
    db.db.exec("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES ('a','a','a',1),('b','b','b',1); INSERT INTO relations VALUES ('r','a','b','a','active',1,1); INSERT INTO soccer_matches(match_id,relation_id,first_attacker,status,deadline_at,last_seen_lo,last_seen_hi,created_at,updated_at) VALUES('m','r','a','playing',100,1,1,1,1); PRAGMA user_version=3;");
    assert.deepEqual(db.migrate(migrations),{from:3,to:5,applied:true,stampedExisting:false});
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_matches WHERE match_id='m' AND status='playing'"),1);
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_invitations"),0);
  } finally { db.close(); }
});

test("100 simultaneous claims cannot activate more than one partner", async () => {
  const db = new SqliteD1(":memory:");
  try {
    db.migrate(migrations);
    const addAccount = db.db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES (?, ?, ?, 1)");
    addAccount.run("a", "a", "a");
    for (let i = 0; i < 100; i++) {
      const id = `b${String(i).padStart(3, "0")}`;
      addAccount.run(id, id, id);
    }
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => {
      const id = `b${String(i).padStart(3, "0")}`;
      return db.prepare("INSERT INTO relations VALUES (?, 'a', ?, 'a', 'active', 1, 1)").bind(`r${i}`, id).run();
    }));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(db.scalar("SELECT count(*) FROM relations WHERE status='active'"), 1);
  } finally { db.close(); }
});
