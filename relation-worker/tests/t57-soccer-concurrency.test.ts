import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import { call, jsonHeaders, pairAccounts, register, setupEnv } from "./support/m1-harness.ts";

test("eight independent connections serialize soccer actions, retries and timeout settlement", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "t57-soccer-race-"));
  const filename = path.join(dir, "soccer.sqlite");
  const db = new SqliteD1(filename);
  db.migrate(fileURLToPath(new URL("../migrations/", import.meta.url)));
  const { env } = setupEnv();
  env.DB = db;
  try {
    const a = await register(env, "connections-a");
    const b = await register(env, "connections-b");
    const stranger = await register(env, "connections-c");
    const { relation_id } = await pairAccounts(env, a, b);
    const create = await call(env,"/v1/soccer/matches",{method:"POST",headers:jsonHeaders(a.device_token),body:JSON.stringify({relation_id,client_action_id:crypto.randomUUID()})});
    assert.equal(create.status, 200);
    const invite = await create.json() as {match_id:string;version:number};
    const accepted = await call(env,`/v1/soccer/matches/${invite.match_id}/accept`,{method:"POST",headers:jsonHeaders(b.device_token),body:JSON.stringify({client_action_id:crypto.randomUUID(),version:invite.version})});
    assert.equal(accepted.status,200);
    const state = await accepted.json() as {match_id:string;version:number};
    const endpoint = `/v1/soccer/matches/${state.match_id}`;
    const run = async (body: unknown, token = a.device_token, method = "POST", suffix = "/act") => {
      const shared = new SharedArrayBuffer(8);
      const gate = new Int32Array(shared);
      const threads = Array.from({length:8}, (_, index) => new Worker(new URL("./support/soccer-race-worker.ts", import.meta.url), {workerData:{filename,gate:shared,token,path:endpoint+suffix,method,body:Array.isArray(body) ? body[index] : body}}));
      const results = threads.map(thread => new Promise<{status:number;body:unknown;error?:string}>((resolve,reject) => { thread.once("message",resolve); thread.once("error",reject); }));
      const deadline = Date.now() + 15_000;
      while (Atomics.load(gate,1) < 8 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,5));
      if (Atomics.load(gate,1) < 8) {
        await Promise.all(threads.map(thread => thread.terminate()));
        throw new Error("Timed out waiting for independent SQLite connections");
      }
      Atomics.store(gate,0,1); Atomics.notify(gate,0,8);
      return Promise.all(results);
    };
    const actionId = crypto.randomUUID();
    const shot = {client_action_id:actionId,turn:1,version:state.version,kind:"shot",direction:"left"};
    const replies = await run(shot);
    assert.ok(replies.every(reply => reply.status === 200), JSON.stringify(replies));
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_actions WHERE match_id=? AND kind='shot'",state.match_id),1);
    assert.equal(db.scalar("SELECT version FROM soccer_matches WHERE match_id=?",state.match_id),state.version+1);
    const altered = await run({...shot,direction:"right"});
    assert.ok(altered.every(reply => reply.status === 409),JSON.stringify(altered));
    const strangerReplies = await run(undefined,stranger.device_token,"GET","");
    assert.ok(strangerReplies.every(reply => reply.status === 403),JSON.stringify(strangerReplies));
    const now = Math.floor(Date.now()/1000);
    db.db.prepare("UPDATE soccer_matches SET deadline_at=?,last_seen_lo=?,last_seen_hi=? WHERE match_id=?").run(now-1,now,now,state.match_id);
    const polls = await run(undefined,b.device_token,"GET","");
    assert.ok(polls.every(reply => reply.status === 200),JSON.stringify(polls));
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_rounds WHERE match_id=? AND turn=1 AND settled_at IS NOT NULL AND goal=1",state.match_id),1);
    assert.equal(db.scalar("SELECT turn FROM soccer_matches WHERE match_id=?",state.match_id),2);
    assert.equal(db.scalar("SELECT score_lo+score_hi FROM soccer_matches WHERE match_id=?",state.match_id),1);
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_rounds WHERE match_id=?",state.match_id),2);
    const currentVersion = db.scalar<number>("SELECT version FROM soccer_matches WHERE match_id=?",state.match_id)!;
    const competing = await run(Array.from({length:8}, () => ({client_action_id:crypto.randomUUID(),turn:2,version:currentVersion,kind:"shot",direction:"right"})),b.device_token);
    assert.equal(competing.filter(reply => reply.status===200).length,1,JSON.stringify(competing));
    assert.equal(competing.filter(reply => reply.status===409).length,7,JSON.stringify(competing));
    assert.equal(db.scalar("SELECT COUNT(*) FROM soccer_actions WHERE match_id=? AND turn=2 AND kind='shot'",state.match_id),1);
  } finally { db.close(); }
});
