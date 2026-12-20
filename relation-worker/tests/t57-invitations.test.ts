import test from "node:test";
import assert from "node:assert/strict";
import { call, jsonHeaders, pairAccounts, register, setupEnv } from "./support/m1-harness.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { SqliteD1 } from "../server/sqlite-d1.ts";

test("invitations require the recipient and acceptance starts the clock exactly once", async () => {
  const {env,d1} = setupEnv();
  const a = await register(env,"invite-a"), b = await register(env,"invite-b"), stranger = await register(env,"invite-c");
  const {relation_id} = await pairAccounts(env,a,b);
  const post = (path:string, token:string, body:unknown) => call(env,path,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify(body)});
  const create = {relation_id,client_action_id:crypto.randomUUID()};
  const created = await post("/v1/soccer/matches",a.device_token,create);
  assert.equal(created.status,200);
  const invite = await created.json() as {match_id:string;status:string;version:number;deadline_at:number;rounds:unknown[]};
  assert.equal(invite.status,"pending");
  assert.equal(invite.rounds.length,0);
  const replay = await (await post("/v1/soccer/matches",a.device_token,create)).json() as {match_id:string};
  assert.equal(replay.match_id,invite.match_id);
  assert.equal(d1.scalar("SELECT COUNT(*) FROM soccer_matches"),0);
  const base = `/v1/soccer/matches/${invite.match_id}`;
  assert.equal((await post(`${base}/act`,a.device_token,{client_action_id:crypto.randomUUID(),turn:1,version:0,kind:"shot",direction:"left"})).status,403);
  assert.equal((await post(`${base}/accept`,a.device_token,{client_action_id:crypto.randomUUID(),version:0})).status,403);
  assert.equal((await post(`${base}/accept`,stranger.device_token,{client_action_id:crypto.randomUUID(),version:0})).status,403);
  assert.equal((await post("/v1/soccer/matches",b.device_token,{relation_id,client_action_id:crypto.randomUUID()})).status,409);
  const accept = {client_action_id:crypto.randomUUID(),version:0};
  const [accepted,rejected] = await Promise.all([
    post(`${base}/accept`,b.device_token,accept),
    post(`${base}/reject`,b.device_token,{client_action_id:crypto.randomUUID(),version:0}),
  ]);
  assert.deepEqual([accepted.status,rejected.status].sort(),[200,409]);
  const state = await call(env,base,{headers:jsonHeaders(a.device_token)});
  const snap = await state.json() as {status:string;version:number;rounds:unknown[];deadline_at:number};
  if (snap.status === "playing") {
    assert.equal((await post(`${base}/accept`,b.device_token,accept)).status,200);
    assert.equal((await post(`${base}/reject`,b.device_token,accept)).status,409);
    assert.equal(snap.rounds.length,1);
    assert.ok(snap.deadline_at >= Math.floor(Date.now()/1000)+29);
  } else assert.equal(snap.status,"rejected");
  assert.equal(d1.scalar("SELECT COUNT(*) FROM soccer_matches") as number, snap.status === "playing" ? 1 : 0);
});

test("independent connections serialize simultaneous accept and reject", async () => {
  const filename = path.join(mkdtempSync(path.join(tmpdir(),"t57-invitation-race-")),"race.sqlite");
  const db = new SqliteD1(filename);
  db.migrate(fileURLToPath(new URL("../migrations/",import.meta.url)));
  const {env} = setupEnv(); env.DB = db;
  try {
    const a = await register(env,"invite-race-a"), b = await register(env,"invite-race-b");
    const {relation_id} = await pairAccounts(env,a,b);
    const created = await call(env,"/v1/soccer/matches",{method:"POST",headers:jsonHeaders(a.device_token),body:JSON.stringify({relation_id,client_action_id:crypto.randomUUID()})});
    const invite = await created.json() as {match_id:string;version:number};
    const gate = new SharedArrayBuffer(8);
    const words = new Int32Array(gate);
    const workers = ["accept","reject"].map(op => new Worker(new URL("./support/soccer-race-worker.ts",import.meta.url),{workerData:{filename,gate,token:b.device_token,path:`/v1/soccer/matches/${invite.match_id}/${op}`,method:"POST",body:{client_action_id:crypto.randomUUID(),version:invite.version}}}));
    const results = workers.map(worker => new Promise<{status:number}>( (resolve,reject) => { worker.once("message",resolve); worker.once("error",reject); }));
    const deadline = Date.now()+15000;
    while (Atomics.load(words,1)<2 && Date.now()<deadline) await new Promise(resolve => setTimeout(resolve,5));
    if (Atomics.load(words,1)<2) { await Promise.all(workers.map(worker => worker.terminate())); throw new Error("workers timed out"); }
    Atomics.store(words,0,1); Atomics.notify(words,0,2);
    const replies = await Promise.all(results);
    assert.deepEqual(replies.map(reply=>reply.status).sort(),[200,409]);
    const state = db.scalar<string>("SELECT state FROM soccer_invitations WHERE match_id=?",invite.match_id);
    assert.ok(state === "accepted" || state === "rejected");
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_matches"),state === "accepted" ? 1 : 0);
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_rounds"),state === "accepted" ? 1 : 0);
  } finally { db.close(); }
});

test("cancel, rejection, expiration boundary and relationship revocation never score", async t => {
  const {env,d1} = setupEnv();
  const a = await register(env,"invite-exp-a"), b = await register(env,"invite-exp-b");
  const {relation_id} = await pairAccounts(env,a,b);
  const post = (path:string, token:string, body:unknown) => call(env,path,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify(body)});
  const create = async () => (await (await post("/v1/soccer/matches",a.device_token,{relation_id,client_action_id:crypto.randomUUID()})).json()) as {match_id:string;version:number;deadline_at:number};
  let invitation = await create();
  let url = `/v1/soccer/matches/${invitation.match_id}`;
  const cancel = {client_action_id:crypto.randomUUID(),version:0};
  assert.equal((await post(`${url}/cancel`,b.device_token,cancel)).status,403);
  assert.equal((await post(`${url}/cancel`,a.device_token,cancel)).status,200);
  assert.equal((await post(`${url}/cancel`,a.device_token,cancel)).status,200);
  invitation = await create(); url = `/v1/soccer/matches/${invitation.match_id}`;
  assert.equal((await post(`${url}/reject`,b.device_token,{client_action_id:crypto.randomUUID(),version:0})).status,200);
  invitation = await create(); url = `/v1/soccer/matches/${invitation.match_id}`;
  t.mock.method(Date,"now",() => invitation.deadline_at*1000);
  assert.equal((await post(`${url}/accept`,b.device_token,{client_action_id:crypto.randomUUID(),version:0})).status,409);
  const expired = await (await call(env,url,{headers:jsonHeaders(a.device_token)})).json() as {status:string};
  assert.equal(expired.status,"expired");
  invitation = await create(); url = `/v1/soccer/matches/${invitation.match_id}`;
  assert.equal((await call(env,`/v1/relations/${relation_id}`,{method:"DELETE",headers:jsonHeaders(a.device_token)})).status,200);
  assert.equal((await post(`${url}/accept`,b.device_token,{client_action_id:crypto.randomUUID(),version:0})).status,403);
  assert.equal(d1.scalar("SELECT COUNT(*) FROM soccer_matches"),0);
});

test("blocking cancels an invitation and rejects subsequent access", async () => {
  const {env,d1} = setupEnv();
  const a = await register(env,"invite-block-a"), b = await register(env,"invite-block-b");
  const {relation_id} = await pairAccounts(env,a,b);
  const created = await call(env,"/v1/soccer/matches",{method:"POST",headers:jsonHeaders(a.device_token),body:JSON.stringify({relation_id,client_action_id:crypto.randomUUID()})});
  const invite = await created.json() as {match_id:string;version:number};
  assert.equal((await call(env,`/v1/blocks/${b.account_id}`,{method:"POST",headers:jsonHeaders(a.device_token)})).status,200);
  const response = await call(env,`/v1/soccer/matches/${invite.match_id}/accept`,{method:"POST",headers:jsonHeaders(b.device_token),body:JSON.stringify({client_action_id:crypto.randomUUID(),version:invite.version})});
  assert.equal(response.status,403);
  assert.equal(d1.scalar("SELECT state FROM soccer_invitations WHERE match_id=?",invite.match_id),"aborted");
  assert.equal(d1.scalar("SELECT COUNT(*) FROM soccer_matches"),0);
});
