import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import worker from "../src/index.ts";
import { sha256Hex } from "../src/auth.ts";

test("report accepts only a category and server-derived evidence for known peers", async () => {
 const db=new SqliteD1(":memory:");
 try {
  db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
  const a="00000000-0000-4000-8000-000000000001",b="00000000-0000-4000-8000-000000000002",token="a".repeat(64);
  const add=db.db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES (?,?,?,1)"); add.run(a,"a","a"); add.run(b,"b","b");
  db.db.prepare("INSERT INTO devices(device_id,account_id,device_name,platform,app_version,device_token_hash,refresh_token_hash,token_issued_at,created_at) VALUES ('device000',?,'d','unknown','1',?,?,1,1)").run(a,await sha256Hex(token),"b".repeat(64));
  const send=(data: unknown)=>worker.fetch(new Request("http://local/v1/reports",{method:"POST",headers:{authorization:`Bearer ${token}`},body:JSON.stringify(data)}),{DB:db,DISABLE_RATE_LIMIT:"1"});
  assert.equal((await send({account_id:b,reason:"spam"})).status,403);
  db.db.prepare("INSERT INTO relations VALUES ('r',?,?,?,'revoked',1,1)").run(a,b,a);
  assert.equal((await send({account_id:b,reason:"spam",message:"private"})).status,400);
  const response=await send({account_id:b,reason:"spam"});
  assert.equal(response.status,201);
  const report=await response.json() as { report_id:string };
  const evidence=String(db.scalar("SELECT evidence_json FROM reports"));
  assert.match(evidence,/revoked/); assert.doesNotMatch(evidence,/private/);
  const admin="c".repeat(64);
  const env={DB:db,DISABLE_RATE_LIMIT:"1",REPORT_ADMIN_TOKEN:admin};
  assert.equal((await worker.fetch(new Request("http://local/v1/admin/reports"),env)).status,401);
  const headers={authorization:`Bearer ${admin}`};
  assert.equal((await worker.fetch(new Request("http://local/v1/admin/reports",{headers}),env)).status,200);
  const review=await worker.fetch(new Request(`http://local/v1/admin/reports/${report.report_id}`,{method:"POST",headers,body:JSON.stringify({status:"resolved"})}),env);
  assert.equal(review.status,200);
  assert.equal(db.scalar("SELECT status FROM reports"),"resolved");
  assert.equal(db.scalar("SELECT count(*) FROM report_audit"),2);
 } finally { db.close(); }
});
