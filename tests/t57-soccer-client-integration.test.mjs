import test from "node:test";
import assert from "node:assert/strict";
import { SoccerSync } from "../src/plugins/relation/soccerSync.ts";
import { call, jsonHeaders, pairAccounts, register, setupEnv } from "../relation-worker/tests/support/m1-harness.ts";

test("100 two-controller games recover dropped and reordered replies without duplicate scoring", async t => {
  // Polls are driven explicitly so that the test does not wait on wall-clock timers.
  t.mock.method(globalThis, "setTimeout", () => 1);
  t.mock.method(globalThis, "clearTimeout", () => {});
  for (let scenario = 0; scenario < 100; scenario++) {
  const { env, d1 } = setupEnv();
  const a = await register(env, "client-a");
  const b = await register(env, "client-b");
  const { relation_id } = await pairAccounts(env, a, b);
  let delayed = [];
  const transport = token => {
    const lost = new Set();
    const request = async (path, method = "GET", body) => {
      const response = await call(env, path, { method, headers: jsonHeaders(token), ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!response.ok) throw Object.assign(new Error("request failed"), { status: response.status });
      return response.json();
    };
    return {
      soccerActive: id => request(`/v1/soccer/matches/active?relation_id=${id}`).then(r => r.match === null ? null : r),
      soccerGet: id => request(`/v1/soccer/matches/${id}`),
      soccerCreate: (id, key) => request("/v1/soccer/matches", "POST", { relation_id: id, client_action_id: key }),
      soccerAct: async (id, command) => {
        const path = `/v1/soccer/matches/${id}/act`;
        const result = await request(path, "POST", command);
        if (!lost.has(command.client_action_id)) {
          lost.add(command.client_action_id);
          for (let i = 0; i < 100; i++) delayed.push(await request(path, "POST", command));
          throw new Error("response lost");
        }
        return result;
      },
      soccerResign: (id, key, version) => request(`/v1/soccer/matches/${id}/resign`, "POST", { client_action_id: key, version }),
      soccerInvitation: (id, operation, key, version) => request(`/v1/soccer/matches/${id}/${operation}`, "POST", { client_action_id: key, version }),
    };
  };
  const views = [null, null];
  const clients = [a, b].map((account, i) => new SoccerSync(transport(account.device_token), relation_id, state => { views[i] = state.snapshot; }));
  const wait = async client => { while (client.busy) await new Promise(resolve => setImmediate(resolve)); };
  const refresh = async client => { await client.poll(client.epoch); };
  try {
    clients.forEach(client => client.start());
    await Promise.all(clients.map(wait));
    await clients[0].create();
    await refresh(clients[1]);
    assert.equal(views[1].status, "pending");
    await clients[1].invitation("accept");
    await refresh(clients[0]);
    for (let turn = 1; turn <= 6; turn++) {
      const attacker = (turn - 1) % 2;
      const defender = 1 - attacker;
      await assert.rejects(clients[attacker].act({ kind: "shot", direction: "left" }));
      await clients[attacker].retry();
      await refresh(clients[defender]);
      await assert.rejects(clients[defender].act({ kind: "save", direction: "right" }));
      await clients[defender].retry();
      await refresh(clients[attacker]);
      // Deliver the older duplicate replies in reverse order after settlement.
      for (const snapshot of delayed.reverse()) clients[attacker].accept(snapshot);
      delayed = [];
      assert.equal(views[attacker].score_lo + views[attacker].score_hi, turn);
      if (turn < 6) {
        clients[defender].stop();
        clients[defender].start();
        await wait(clients[defender]);
        assert.equal(views[defender].score_lo + views[defender].score_hi, turn);
      }
    }
    assert.equal(views[0].status, "finished");
    assert.equal(d1.scalar("SELECT score_lo+score_hi FROM soccer_matches WHERE relation_id=?", relation_id), 6);
    assert.equal(d1.scalar("SELECT COUNT(*) FROM soccer_actions WHERE kind IN ('shot','save')"), 12);
  } finally { clients.forEach(client => client.stop()); }
  }
});
