import test from "node:test";
import assert from "node:assert/strict";
import { applySoccerAction, settleSoccerRound, soccerAttacker, type SoccerRound } from "../src/soccer-rules.ts";
import { call, jsonHeaders, pairAccounts, register, setupEnv } from "./support/m1-harness.ts";
import type { Env } from "../src/db.ts";

async function acceptInvite(env: Env, token: string, response: Response): Promise<Response> {
  const invitation = await response.json() as {match_id:string;version:number};
  const accepted = await call(env,`/v1/soccer/matches/${invitation.match_id}/accept`,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify({client_action_id:crypto.randomUUID(),version:invitation.version})});
  assert.equal(accepted.status,200);
  return accepted;
}

test("six alternating attacks are settled only after both choices or timeout", () => {
  const scores: Record<string, number> = { a: 0, b: 0 };
  for (let turn = 1; turn <= 6; turn++) {
    const attacker = soccerAttacker(turn, "a", "b");
    const defender = attacker === "a" ? "b" : "a";
    let round: SoccerRound = { turn, attacker, defender, passed: false, shot: null, save: null };
    assert.equal(applySoccerAction(round, defender, { kind: "pass" }), null);
    round = applySoccerAction(round, attacker, { kind: "pass" })!;
    assert.equal(applySoccerAction(round, attacker, { kind: "pass" }), null);
    round = applySoccerAction(round, attacker, { kind: "shot", direction: "left" })!;
    assert.equal(settleSoccerRound(round, false), null);
    round = applySoccerAction(round, defender, { kind: "save", direction: attacker === "a" ? "right" : "left" })!;
    if (settleSoccerRound(round, false)?.goal) scores[attacker] = (scores[attacker] ?? 0) + 1;
  }
  assert.deepEqual(scores, { a: 3, b: 0 });
});

test("blocking and unbinding abort an in-progress match in the relation transaction", async () => {
  for (const operation of ["block", "revoke"]) {
    const { env, d1 } = setupEnv();
    const a = await register(env, `a-${operation}`);
    const b = await register(env, `b-${operation}`);
    const { relation_id } = await pairAccounts(env, a, b);
    d1.db.prepare("INSERT INTO soccer_matches (match_id,relation_id,first_attacker,status,deadline_at,last_seen_lo,last_seen_hi,created_at,updated_at) VALUES ('match',?,?,'playing',100,1,1,1,1)").run(relation_id, a.account_id);
    const response = operation === "block"
      ? await call(env, `/v1/blocks/${b.account_id}`, { method: "POST", headers: jsonHeaders(a.device_token) })
      : await call(env, `/v1/relations/${relation_id}`, { method: "DELETE", headers: jsonHeaders(a.device_token) });
    assert.equal(response.status, 200);
    assert.deepEqual(d1.db.prepare("SELECT status,end_reason FROM soccer_matches WHERE match_id='match'").get(), Object.assign(Object.create(null), { status: "aborted", end_reason: operation === "block" ? "blocked" : "revoked" }));
  }
});

test("timeout does not award a missing shot and awards an unanswered shot", () => {
  const round: SoccerRound = { turn: 1, attacker: "a", defender: "b", passed: false, shot: null, save: null };
  assert.deepEqual(settleSoccerRound(round, true), { goal: false });
  assert.deepEqual(settleSoccerRound({ ...round, shot: "center" }, true), { goal: true });
  assert.throws(() => soccerAttacker(7, "a", "b"), RangeError);
});

test("HTTP match accepts six authoritative rounds and rejects tampering", async () => {
  const { env } = setupEnv();
  const a = await register(env, "soccer-a");
  const b = await register(env, "soccer-b");
  const { relation_id } = await pairAccounts(env, a, b);
  const post = (path: string, token: string, body: unknown) => call(env,path,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify(body)});
  const created = await post("/v1/soccer/matches", a.device_token, { relation_id, client_action_id: crypto.randomUUID() });
  assert.equal(created.status, 200, await created.clone().text());
  let state = await (await acceptInvite(env,b.device_token,created)).json() as {match_id:string; version:number; turn:number; status:string; score_lo:number; score_hi:number; winner_account:string|null};
  const path = `/v1/soccer/matches/${state.match_id}/act`;
  let response = await post(path,a.device_token,{client_action_id:crypto.randomUUID(),turn:1,version:state.version,kind:"shot",direction:"left",score:100});
  assert.equal(response.status,400);
  for (let turn=1;turn<=6;turn++) {
    const attacker = turn % 2 ? a : b;
    const defender = turn % 2 ? b : a;
    const shot = {client_action_id:crypto.randomUUID(),turn,version:state.version,kind:"shot",direction:"left"};
    response = await post(path,attacker.device_token,shot);
    assert.equal(response.status,200,await response.clone().text());
    state = await response.json() as typeof state;
    const retry = await post(path,attacker.device_token,shot);
    assert.equal(retry.status,200);
    const conflict = await post(path,attacker.device_token,{...shot,direction:"right"});
    assert.equal(conflict.status,409);
    response = await post(path,defender.device_token,{client_action_id:crypto.randomUUID(),turn,version:state.version,kind:"save",direction:turn%2 ? "right" : "left"});
    assert.equal(response.status,200,await response.clone().text());
    state = await response.json() as typeof state;
  }
  assert.equal(state.status,"finished");
  assert.equal(state.winner_account,a.account_id);
});

test("concurrent actions have one winner and polling restores then closes a disconnected match", async () => {
  const { env, d1 } = setupEnv();
  const a = await register(env,"race-a");
  const b = await register(env,"race-b");
  const outsider = await register(env,"race-c");
  const { relation_id } = await pairAccounts(env,a,b);
  const post = (path: string, token: string, body: unknown) => call(env,path,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify(body)});
  const bad = await post("/v1/soccer/matches",outsider.device_token,{relation_id,client_action_id:crypto.randomUUID()});
  assert.equal(bad.status,403);
  const created = await post("/v1/soccer/matches",a.device_token,{relation_id,client_action_id:crypto.randomUUID()});
  assert.equal(created.status,200);
  const state = await (await acceptInvite(env,b.device_token,created)).json() as {match_id:string;version:number};
  const path = `/v1/soccer/matches/${state.match_id}`;
  const races = await Promise.all(Array.from({length:8},()=>post(`${path}/act`,a.device_token,{client_action_id:crypto.randomUUID(),turn:1,version:state.version,kind:"shot",direction:"left"})));
  assert.equal(races.filter(r=>r.status===200).length,1);
  assert.equal(races.filter(r=>r.status===409).length,7);
  const now = Math.floor(Date.now()/1000);
  d1.db.prepare("UPDATE soccer_matches SET last_seen_lo=?,last_seen_hi=?,deadline_at=? WHERE match_id=?").run(now-29,now-29,now+20,state.match_id);
  const restored = await call(env,path,{headers:jsonHeaders(a.device_token)});
  assert.equal(restored.status,200);
  const view = await restored.json() as {status:string;rounds:Array<{shot:string}>};
  assert.equal(view.status,"playing");
  assert.equal(view.rounds[0]?.shot,"left");
  const actorIsLo = a.account_id < b.account_id;
  d1.db.prepare(`UPDATE soccer_matches SET ${actorIsLo ? "last_seen_hi" : "last_seen_lo"}=? WHERE match_id=?`).run(now-31,state.match_id);
  const ended = await call(env,path,{headers:jsonHeaders(a.device_token)});
  const final = await ended.json() as {status:string;winner_account:string;end_reason:string};
  assert.equal(final.status,"finished");
  assert.equal(final.winner_account,a.account_id);
  assert.equal(final.end_reason,"disconnect");
});

test("round timeout is settled by polling and blocking denies later actions", async () => {
  const { env, d1 } = setupEnv();
  const a = await register(env,"timeout-a");
  const b = await register(env,"timeout-b");
  const { relation_id } = await pairAccounts(env,a,b);
  const send = (path: string, token: string, method: string, body?: unknown) => call(env,path,{method,headers:jsonHeaders(token),...(body === undefined ? {} : {body:JSON.stringify(body)})});
  const created = await send("/v1/soccer/matches",a.device_token,"POST",{relation_id,client_action_id:crypto.randomUUID()});
  const match = await (await acceptInvite(env,b.device_token,created)).json() as {match_id:string;version:number};
  const path = `/v1/soccer/matches/${match.match_id}`;
  const shot = await send(`${path}/act`,a.device_token,"POST",{client_action_id:crypto.randomUUID(),turn:1,version:match.version,kind:"shot",direction:"left"});
  assert.equal(shot.status,200);
  d1.db.prepare("UPDATE soccer_matches SET deadline_at=? WHERE match_id=?").run(Math.floor(Date.now()/1000)-1,match.match_id);
  const response = await send(path,b.device_token,"GET");
  const result = await response.json() as {turn:number;rounds:Array<{goal:number}>};
  assert.equal(result.turn,2);
  assert.equal(result.rounds[0]?.goal,1);
  assert.equal((await send(`/v1/blocks/${b.account_id}`,a.device_token,"POST")).status,200);
  assert.equal((await send(path,b.device_token,"GET")).status,403);
  assert.equal((await send(`${path}/act`,b.device_token,"POST",{client_action_id:crypto.randomUUID(),turn:2,version:2,kind:"shot",direction:"left"})).status,403);
  assert.equal(d1.scalar("SELECT status FROM soccer_matches WHERE match_id=?",match.match_id),"aborted");
});

test("a player can resign and the same request can be retried", async () => {
  const { env } = setupEnv();
  const a = await register(env,"resign-a");
  const b = await register(env,"resign-b");
  const { relation_id } = await pairAccounts(env,a,b);
  const send = (path:string, token:string, body:unknown) => call(env,path,{method:"POST",headers:jsonHeaders(token),body:JSON.stringify(body)});
  const created = await send("/v1/soccer/matches",a.device_token,{relation_id,client_action_id:crypto.randomUUID()});
  const match = await (await acceptInvite(env,b.device_token,created)).json() as {match_id:string;version:number};
  const path = `/v1/soccer/matches/${match.match_id}/resign`;
  const body = {client_action_id:crypto.randomUUID(),version:match.version};
  const res = await send(path,a.device_token,body);
  assert.equal(res.status,200);
  const result = await res.json() as {status:string;winner_account:string;end_reason:string};
  assert.deepEqual([result.status,result.winner_account,result.end_reason],["finished",b.account_id,"resigned"]);
  assert.equal((await send(path,a.device_token,body)).status,200);
});

test("reconnect at 30 seconds pauses the round deadline and retains the action", async (t) => {
  const { env, d1 } = setupEnv();
  const a = await register(env,"reconnect-a");
  const b = await register(env,"reconnect-b");
  const { relation_id } = await pairAccounts(env,a,b);
  const create = await call(env,"/v1/soccer/matches",{method:"POST",headers:jsonHeaders(a.device_token),body:JSON.stringify({relation_id,client_action_id:crypto.randomUUID()})});
  const initial = await (await acceptInvite(env,b.device_token,create)).json() as {match_id:string;version:number};
  const path = `/v1/soccer/matches/${initial.match_id}`;
  const shot = await call(env,`${path}/act`,{method:"POST",headers:jsonHeaders(a.device_token),body:JSON.stringify({client_action_id:crypto.randomUUID(),turn:1,version:initial.version,kind:"shot",direction:"left"})});
  assert.equal(shot.status,200);
  const now = Math.floor(Date.now()/1000);
  t.mock.method(Date,"now",() => now * 1000);
  const own = a.account_id < b.account_id ? "last_seen_lo" : "last_seen_hi";
  const peer = a.account_id < b.account_id ? "last_seen_hi" : "last_seen_lo";
  d1.db.prepare(`UPDATE soccer_matches SET ${own}=?,${peer}=?,deadline_at=? WHERE match_id=?`).run(now-30,now,now-1,initial.match_id);
  const response = await call(env,path,{headers:jsonHeaders(a.device_token)});
  const state = await response.json() as {status:string;turn:number;deadline_at:number;rounds:Array<{shot:string}>};
  assert.equal(state.status,"playing");
  assert.equal(state.turn,1);
  assert.equal(state.rounds[0]?.shot,"left");
  assert.ok(state.deadline_at > now);
  const version = d1.scalar<number>("SELECT version FROM soccer_matches WHERE match_id=?",initial.match_id);
  await call(env,path,{headers:jsonHeaders(a.device_token)});
  assert.equal(d1.scalar("SELECT version FROM soccer_matches WHERE match_id=?",initial.match_id),version);
});
