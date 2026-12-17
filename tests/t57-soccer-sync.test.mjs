import test from "node:test";
import assert from "node:assert/strict";
import { SoccerSync } from "../src/plugins/relation/soccerSync.ts";
import { isVisibleSoccerInvite } from "../src/plugins/relation/soccerInvitationNotice.ts";

const relation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const initial = { match_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", relation_id: relation,
  status: "playing", turn: 1, version: 0, score_lo: 0, score_hi: 0,
  deadline_at: 1, paused_at: null, winner_account: null, end_reason: null, rounds: [] };
const tick = () => new Promise(resolve => setImmediate(resolve));

test("invitation notices only show unexpired incoming pending invitations", () => {
  const invitation = {...initial, status:"pending", inviter_account:"peer", deadline_at:101};
  assert.equal(isVisibleSoccerInvite(invitation,"self",100_000),true);
  assert.equal(isVisibleSoccerInvite(invitation,"peer",100_000),false);
  assert.equal(isVisibleSoccerInvite(invitation,"self",101_000),false);
  assert.equal(isVisibleSoccerInvite({...invitation,status:"cancelled"},"self",100_000),false);
  assert.equal(isVisibleSoccerInvite(null,"self",100_000),false);
});

test("lost responses reuse the same action id; stale snapshots and stopped responses are ignored", async () => {
  let active = initial;
  let calls = [];
  let states = [];
  const api = {
    soccerActive: async () => active,
    soccerGet: async () => active,
    soccerCreate: async () => initial,
    soccerAct: async (_id, command) => {
      calls.push(command);
      if (calls.length === 1) throw new Error("lost response");
      return { ...initial, version: 2, score_lo: 1 };
    },
    soccerResign: async () => initial,
  };
  const sync = new SoccerSync(api, relation, state => states.push(state));
  sync.start();
  await tick();
  await assert.rejects(sync.act({ kind: "shot", direction: "left" }));
  assert.equal(states.at(-1).pending, true);
  await sync.retry();
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(states.at(-1).snapshot.score_lo, 1);
  sync.accept({ ...initial, version: 1, score_lo: 0 });
  assert.equal(states.at(-1).snapshot.score_lo, 1);
  sync.stop();
});

test("polls do not overlap and responses after stop are discarded", async () => {
  let resolve;
  let count = 0;
  let states = [];
  const delayed = new Promise(r => { resolve = r; });
  const api = { soccerActive: () => { count++; return delayed; }, soccerGet: async () => initial,
    soccerCreate: async () => initial, soccerAct: async () => initial, soccerResign: async () => initial };
  const sync = new SoccerSync(api, relation, state => states.push(state));
  sync.start();
  await assert.rejects(sync.create(), /soccer_busy/);
  sync.stop();
  resolve(initial);
  await tick();
  assert.equal(count, 1);
  assert.equal(states.length, 0);
});

test("conflicts fetch the current snapshot and forbidden access tears down the scene", async () => {
  const states = [];
  let disposed = 0;
  const api = {
    soccerActive: async () => initial,
    soccerGet: async () => ({ ...initial, version: 3, turn: 2, score_hi: 1 }),
    soccerCreate: async () => initial,
    soccerAct: async () => { throw Object.assign(new Error("conflict"), { status: 409 }); },
    soccerResign: async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); },
  };
  const sync = new SoccerSync(api, relation, state => states.push(state), { render() {}, dispose() { disposed++; } });
  sync.start();
  await tick();
  await assert.rejects(sync.act({ kind: "pass" }));
  assert.equal(states.at(-1).snapshot.version, 3);
  assert.equal(states.at(-1).pending, false);
  await assert.rejects(sync.resign());
  assert.equal(disposed, 1);
  assert.equal(states.at(-1).snapshot, null);
});

test("429 delays retry with the same id and resumes after Retry-After", async t => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  let calls = [];
  const api = { soccerActive: async () => initial, soccerGet: async () => initial,
    soccerCreate: async () => initial, soccerResign: async () => initial,
    soccerAct: async (_id, command) => { calls.push(command); if (calls.length === 1) throw Object.assign(new Error("limited"),{status:429,retryAfterSeconds:7}); return {...initial,version:1}; } };
  const states = [];
  const sync = new SoccerSync(api, relation, value => states.push(value));
  sync.start(); await tick();
  await assert.rejects(sync.act({kind:"pass"}));
  assert.equal(states.at(-1).retryAt,107_000);
  await assert.rejects(sync.retry(),/soccer_busy/);
  assert.equal(calls.length,1);
  now += 7000;
  await sync.retry();
  assert.deepEqual(calls[0],calls[1]);
  sync.stop();
});
