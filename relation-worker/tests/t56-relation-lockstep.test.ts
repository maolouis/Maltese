/**
 * T-56 修复轮：关系与配对候选的状态对账（QA P2/P3）。
 *
 * 缺陷：关系被拉黑/解绑后，原本 `active` 的 `pair_candidates` 行留在 active，
 * UI 同一屏里出现「已配对」+「已解绑」两种自相矛盾的状态。
 * 现在两处终态都在撤销关系的**同一个批次**里写。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  jsonHeaders,
  pairAccounts,
  registerAccount,
  startTestServer,
  type PairCandidate,
} from "./support/server-harness.ts";

async function candidateState(candidateId: string, token: string, baseUrl: string): Promise<PairCandidate> {
  const response = await fetch(`${baseUrl}/v1/pairing/candidates`, { headers: jsonHeaders(token) });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { candidates: PairCandidate[] };
  const row = body.candidates.find((item) => item.candidate_id === candidateId);
  assert.ok(row, "候选行必须仍在列表里（历史记录不删）");
  return row;
}

test("active 之后拉黑：候选同事务落 blocked，关系落 revoked，双方列表一致", async () => {
  const server = await startTestServer({});
  try {
    const a = await registerAccount(server, "device-a", "甲");
    const b = await registerAccount(server, "device-b", "乙");
    const { relation_id, candidate_id } = await pairAccounts(server, a, b);
    assert.equal((await candidateState(candidate_id, a.device_token, server.baseUrl)).state, "active");

    const blocked = await server.fetch(`/v1/blocks/${b.account_id}`, {
      method: "POST",
      headers: jsonHeaders(a.device_token),
    });
    assert.equal(blocked.status, 200);

    assert.equal((await candidateState(candidate_id, a.device_token, server.baseUrl)).state, "blocked");
    assert.equal((await candidateState(candidate_id, b.device_token, server.baseUrl)).state, "blocked");

    const relations = (await (
      await server.fetch("/v1/relations", { headers: jsonHeaders(b.device_token) })
    ).json()) as Array<{ relation_id: string; status: string }>;
    const relation = relations.find((item) => item.relation_id === relation_id);
    assert.equal(relation?.status, "revoked", "关系侧仍是 revoked（解绑/拉黑语义）");

    const stored = await server.db
      .prepare("SELECT state, relation_id FROM pair_candidates WHERE candidate_id = ?")
      .bind(candidate_id)
      .first<{ state: string; relation_id: string | null }>();
    assert.equal(stored?.state, "blocked");
    assert.equal(stored?.relation_id, relation_id, "历史关系指针保留，便于举报取证");
  } finally {
    await server.close();
  }
});

test("active 之后解绑：候选同事务落 cancelled，不再显示已配对", async () => {
  const server = await startTestServer({});
  try {
    const a = await registerAccount(server, "device-a", "甲");
    const b = await registerAccount(server, "device-b", "乙");
    const { relation_id, candidate_id } = await pairAccounts(server, a, b);

    const revoked = await server.fetch(`/v1/relations/${relation_id}`, {
      method: "DELETE",
      headers: jsonHeaders(a.device_token),
    });
    assert.equal(revoked.status, 200);

    assert.equal((await candidateState(candidate_id, a.device_token, server.baseUrl)).state, "cancelled");
    assert.equal((await candidateState(candidate_id, b.device_token, server.baseUrl)).state, "cancelled");

    const stored = await server.db
      .prepare("SELECT state FROM pair_candidates WHERE candidate_id = ?")
      .bind(candidate_id)
      .first<{ state: string }>();
    assert.equal(stored?.state, "cancelled");
  } finally {
    await server.close();
  }
});
