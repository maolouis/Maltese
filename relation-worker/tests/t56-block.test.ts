import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import worker from "../src/index.ts";
import { sha256Hex } from "../src/auth.ts";

test("blocking atomically revokes relationship, pending pairing and RTC delivery", async () => {
 const db = new SqliteD1(":memory:");
 try {
  db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
  const a="00000000-0000-4000-8000-000000000001", b="00000000-0000-4000-8000-000000000002", token="a".repeat(64);
  const add=db.db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES (?,?,?,1)"); add.run(a,"a","a"); add.run(b,"b","b");
  db.db.prepare("INSERT INTO devices(device_id,account_id,device_name,platform,app_version,device_token_hash,refresh_token_hash,token_issued_at,created_at) VALUES ('device000',?,'d','unknown','1',?,?,1,1)").run(a,await sha256Hex(token),"b".repeat(64));
  db.db.prepare("INSERT INTO relations VALUES ('r',?,?,?,'active',1,1)").run(a,b,a);
  db.db.prepare("INSERT INTO pair_candidates(candidate_id,account_lo,account_hi,state,requested_lo,requested_hi,created_by,created_at,updated_at,expires_at) VALUES ('p',?,?,'awaiting_confirmations',1,1,?,1,1,9999999999)").run(a,b,a);
  // 关系成立后历史候选留在 active：拉黑必须把它一起落终态，否则 UI 会同时显示「已配对」「已解绑」。
  db.db.prepare("INSERT INTO pair_candidates(candidate_id,account_lo,account_hi,state,requested_lo,requested_hi,created_by,created_at,updated_at,expires_at,relation_id) VALUES ('p2',?,?,'active',1,1,?,1,1,9999999999,'r')").run(a,b,a);
  db.db.prepare("INSERT INTO rtc_sessions(session_id,relation_id,initiator_account_id,peer_account_id,created_at,expires_at) VALUES ('s','r',?,?,1,9999999999)").run(a,b);
  db.db.exec("INSERT INTO rtc_signals VALUES ('i','s','"+a+"','bye','',0,1,1,121,NULL)");
  const result=await worker.fetch(new Request(`http://local/v1/blocks/${b}`,{method:"POST",headers:{authorization:`Bearer ${token}`}}),{DB:db});
  assert.equal(result.status,200);
  assert.equal(db.scalar("SELECT state FROM pair_candidates WHERE candidate_id='p'"),"blocked");
  assert.equal(db.scalar("SELECT state FROM pair_candidates WHERE candidate_id='p2'"),"blocked","已 active 的历史候选也落终态");
  assert.equal(db.scalar("SELECT status FROM relations WHERE relation_id='r'"),"revoked");
  assert.equal(db.scalar("SELECT count(*) FROM active_partners"),0);
  assert.equal(db.scalar("SELECT state FROM rtc_sessions WHERE session_id='s'"),"closed");
  assert.notEqual(db.scalar("SELECT consumed_at FROM rtc_signals WHERE id='i'"),null);
  assert.throws(() => db.db.exec("UPDATE relations SET status='active' WHERE relation_id='r'"), /blocked_partner/);
 } finally { db.close(); }
});
