import test from "node:test";
import assert from "node:assert/strict";

import {
  LIMITS,
  MAX_ACCOUNTS,
  NETWORK_ACTIONS,
  PRESENCE_FIELDS,
  PRESENCE_OFFLINE_SECONDS,
  PRESENCE_POLL_SECONDS,
  VITALS_FIELDS,
} from "../src/contracts.ts";
import {
  CONNECTION_POLICY,
  STUN_SERVERS,
  TRANSPORT_POLICY,
  TRANSPORT_STATES,
  decideTransport as workerDecide,
  reduceTransportState as workerReduce,
} from "../src/policy.ts";
import {
  CONNECTION,
  NETWORK_ACTIONS as SPIKE_ACTIONS,
  POLICY,
  PRESENCE_DATACHANNEL_FIELDS,
  TRANSPORT_STATES as SPIKE_STATES,
  VITALS_FIELDS as SPIKE_VITALS_FIELDS,
  decideTransport as spikeDecide,
  reduceTransportState as spikeReduce,
} from "../spike/policy.js";

test("spike 镜像与 Worker 权威常量完全一致", () => {
  assert.equal(POLICY.mode, TRANSPORT_POLICY.mode);
  assert.equal(POLICY.relayFallbackMs, TRANSPORT_POLICY.relayFallbackMs);
  assert.equal(POLICY.stunGatherTimeoutMs, TRANSPORT_POLICY.stunGatherTimeoutMs);
  assert.equal(POLICY.paidTurn, TRANSPORT_POLICY.paidTurn);
  assert.equal(POLICY.relayOnlyToggle, TRANSPORT_POLICY.relayOnlyToggle);
  assert.equal(POLICY.ipDisclosureOnFirstEnable, TRANSPORT_POLICY.ipDisclosureOnFirstEnable);
  assert.equal(POLICY.sdpBytes, LIMITS.sdpBytes);
  assert.equal(POLICY.iceBytes, LIMITS.iceBytes);
  assert.equal(POLICY.requestBytes, LIMITS.requestBytes);
  assert.equal(POLICY.datachannelMessageBytes, LIMITS.datachannelMessageBytes);
  assert.equal(POLICY.statusTextChars, LIMITS.statusTextChars);
  assert.equal(POLICY.signalTtlSeconds, LIMITS.signalTtlSeconds);
  assert.equal(POLICY.presencePollSeconds, PRESENCE_POLL_SECONDS);
  assert.equal(POLICY.presenceOfflineSeconds, PRESENCE_OFFLINE_SECONDS);
  assert.equal(POLICY.maxAccounts, MAX_ACCOUNTS);
  assert.deepEqual([...POLICY.stunServers], [...STUN_SERVERS]);
  assert.equal(CONNECTION.iceTimeoutMs, CONNECTION_POLICY.iceTimeoutMs);
  assert.equal(CONNECTION.signalPollMs, CONNECTION_POLICY.signalPollMs);
  assert.equal(CONNECTION.p2pHeartbeatMs, CONNECTION_POLICY.p2pHeartbeatMs);
  assert.equal(
    CONNECTION.missedHeartbeatsBeforeReconnect,
    CONNECTION_POLICY.missedHeartbeatsBeforeReconnect,
  );
  assert.equal(CONNECTION.relayRetryP2pMs, CONNECTION_POLICY.relayRetryP2pMs);
  assert.deepEqual([...SPIKE_STATES], [...TRANSPORT_STATES]);
  assert.deepEqual([...PRESENCE_DATACHANNEL_FIELDS], [...PRESENCE_FIELDS.datachannel]);
  assert.deepEqual([...SPIKE_VITALS_FIELDS], [...VITALS_FIELDS]);
  assert.deepEqual([...SPIKE_ACTIONS], [...NETWORK_ACTIONS]);
});

test("spike 镜像的 decideTransport 与 src/policy.ts 行为一致", () => {
  const scenarios = [
    { webrtcAvailable: true, relayOnly: false, p2pConnected: false, startedAtMs: 0, nowMs: 7_999 },
    { webrtcAvailable: true, relayOnly: false, p2pConnected: false, startedAtMs: 0, nowMs: 8_000 },
    { webrtcAvailable: true, relayOnly: false, p2pConnected: true, startedAtMs: 0, nowMs: 30_000 },
    { webrtcAvailable: false, relayOnly: false, p2pConnected: false, startedAtMs: 0, nowMs: 0 },
    { webrtcAvailable: true, relayOnly: true, p2pConnected: true, startedAtMs: 0, nowMs: 10 },
    { webrtcAvailable: true, relayOnly: false, p2pConnected: false, startedAtMs: 10, nowMs: 5 },
  ];
  for (const scenario of scenarios) {
    assert.deepEqual(spikeDecide(scenario), workerDecide(scenario), JSON.stringify(scenario));
  }
});

test("spike 镜像的 reduceTransportState 与 src/policy.ts 行为一致", () => {
  const events = [
    { type: "open_panel" },
    { type: "session_created" },
    { type: "answer_received" },
    { type: "p2p_open" },
    { type: "ice_timeout" },
    { type: "heartbeat_missed", consecutive: 2 },
    { type: "heartbeat_missed", consecutive: 3 },
    { type: "restart_ice_failed" },
    { type: "relay_retry" },
    { type: "bye" },
    { type: "network_offline" },
    { type: "network_online" },
    { type: "relay_only" },
  ] as const;
  for (const state of [...TRANSPORT_STATES]) {
    for (const event of events) {
      assert.deepEqual(
        spikeReduce(state, event),
        workerReduce(state, event),
        `${state} + ${event.type}`,
      );
    }
  }
});
