/**
 * T-31 M0 WebRTC spike harness（浏览器端，零依赖）。
 *
 * 三个验证目标：
 *  a) 双 RTCPeerConnection + RTCDataChannel loopback：不需要摄像头/麦克风权限，
 *     建连后收发 PetPresence JSON；
 *  b) 三组公共 STUN 的真实 srflx 收集成功率与耗时（只记计数/耗时，不记录任何 IP）；
 *  c) STUN 全失败 / WebRTC 禁用时，8 秒内回退 relay 的状态机行为。
 */
import {
  NETWORK_ACTIONS,
  POLICY,
  PRESENCE_DATACHANNEL_FIELDS,
  VITALS_FIELDS,
  decideTransport,
  detectWebrtc,
  reduceTransportState,
} from "./policy.js";

/** DataChannel `t:"presence"` 样例：与 src/contracts.ts PresenceSignal 同形状。 */
function buildPresence(seq, ts) {
  return {
    t: "presence",
    seq,
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 5, focus: 2 },
    sleep_mode: null,
    status_text: "写代码中",
    ts,
  };
}

/** 模拟「三组 STUN 全不可达」：TEST-NET-1/2/3 文档地址，公网不会响应。 */
const UNREACHABLE_STUN = [
  "stun:192.0.2.1:3478",
  "stun:198.51.100.1:3478",
  "stun:203.0.113.1:3478",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function round1(value) {
  return Math.round(value * 10) / 10;
}

function candidateType(candidate) {
  if (candidate && candidate.type) return candidate.type;
  const text = candidate && typeof candidate.candidate === "string" ? candidate.candidate : "";
  const match = /\btyp\s+(host|srflx|prflx|relay)\b/.exec(text);
  return match ? match[1] : "unknown";
}

function waitForGatherEnd(pc, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
    if (pc.iceGatheringState === "complete") finish();
  });
}

async function runLoopback() {
  const startedAt = performance.now();
  const pc1 = new RTCPeerConnection({ iceServers: [] });
  const pc2 = new RTCPeerConnection({ iceServers: [] });
  const received = [];
  let peerChannel = null;
  const sentAt = { value: 0 };
  const candidates = { pc1ToPc2: 0, pc2ToPc1: 0 };

  try {
    const channel = pc1.createDataChannel("maltese-presence", { ordered: true });
    channel.onmessage = (messageEvent) => {
      received.push(String(messageEvent.data));
    };
    pc2.ondatachannel = (event) => {
      peerChannel = event.channel;
      peerChannel.onmessage = (messageEvent) => {
        received.push(String(messageEvent.data));
      };
    };

    // trickle ICE：两端互相转发 candidate，避免「SDP 交换时还没有 candidate」导致永不连通。
    let pc1RemoteReady = false;
    let pc2RemoteReady = false;
    const pendingToPc1 = [];
    const pendingToPc2 = [];
    pc1.onicecandidate = (event) => {
      if (!event.candidate) return;
      candidates.pc1ToPc2 += 1;
      if (pc2RemoteReady) {
        pc2.addIceCandidate(event.candidate).catch(() => {});
      } else {
        pendingToPc2.push(event.candidate);
      }
    };
    pc2.onicecandidate = (event) => {
      if (!event.candidate) return;
      candidates.pc2ToPc1 += 1;
      if (pc1RemoteReady) {
        pc1.addIceCandidate(event.candidate).catch(() => {});
      } else {
        pendingToPc1.push(event.candidate);
      }
    };

    const openPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("DataChannel 8s 未 open")), 8_000);
      channel.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      channel.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(`DataChannel error: ${event?.error?.message ?? "unknown"}`));
      };
    });

    await pc1.setLocalDescription(await pc1.createOffer());
    await pc2.setRemoteDescription(pc1.localDescription);
    pc2RemoteReady = true;
    for (const candidate of pendingToPc2.splice(0)) {
      await pc2.addIceCandidate(candidate).catch(() => {});
    }
    await pc2.setLocalDescription(await pc2.createAnswer());
    await pc1.setRemoteDescription(pc2.localDescription);
    pc1RemoteReady = true;
    for (const candidate of pendingToPc1.splice(0)) {
      await pc1.addIceCandidate(candidate).catch(() => {});
    }
    await openPromise;

    const payload = JSON.stringify(buildPresence(1, Date.now()));
    sentAt.value = performance.now();
    channel.send(payload);

    const deadline = performance.now() + 3_000;
    while (received.length < 1) {
      if (performance.now() > deadline) throw new Error("对端 3s 未收到 presence");
      await sleep(10);
    }
    const firstBytes = new TextEncoder().encode(received[0]).byteLength;
    const parsed = JSON.parse(received[0]);
    const keysInWhitelist = Object.keys(parsed)
      .filter((key) => key !== "t")
      .every((key) => PRESENCE_DATACHANNEL_FIELDS.includes(key));
    const vitalsInWhitelist =
      parsed.vitals !== null &&
      typeof parsed.vitals === "object" &&
      Object.keys(parsed.vitals).every((key) => VITALS_FIELDS.includes(key));

    if (!peerChannel) throw new Error("对端没有 ondatachannel");
    peerChannel.send(JSON.stringify({ t: "pong", ts: Date.now() }));
    const ackDeadline = performance.now() + 3_000;
    while (received.length < 2) {
      if (performance.now() > ackDeadline) throw new Error("回程 pong 3s 未收到");
      await sleep(10);
    }
    const roundTripMs = performance.now() - sentAt.value;
    const ack = JSON.parse(received[1]);

    return {
      id: "loopback.datachannel",
      ok:
        received.length === 2 &&
        parsed.t === "presence" &&
        parsed.seq === 1 &&
        parsed.online === true &&
        NETWORK_ACTIONS.includes(parsed.action) &&
        keysInWhitelist &&
        vitalsInWhitelist &&
        parsed.sleep_mode === null &&
        parsed.status_text === buildPresence(1, 0).status_text &&
        ack.t === "pong" &&
        firstBytes <= POLICY.datachannelMessageBytes,
      ms: round1(performance.now() - startedAt),
      detail: {
        sentBytes: new TextEncoder().encode(payload).byteLength,
        receivedBytes: firstBytes,
        roundTripMs: round1(roundTripMs),
        receivedType: parsed.t,
        receivedAction: parsed.action,
        receivedKeys: Object.keys(parsed).sort(),
        keysInWhitelist,
        vitalsInWhitelist,
        ackType: ack.t ?? null,
        datachannelLimitBytes: POLICY.datachannelMessageBytes,
        candidates,
        transportHint: `candidates: ${pc1.iceConnectionState}/${pc2.iceConnectionState}`,
      },
    };
  } finally {
    try {
      pc1.close();
      pc2.close();
    } catch {
      /* ignore */
    }
  }
}

async function probeStun(server) {
  const timeoutMs = POLICY.stunGatherTimeoutMs;
  const pc = new RTCPeerConnection({ iceServers: [{ urls: server }] });
  const startedAt = performance.now();
  const counts = { host: 0, srflx: 0, prflx: 0, relay: 0, unknown: 0 };
  let firstSrflxMs = null;

  pc.onicecandidate = (event) => {
    if (!event.candidate) return;
    const type = candidateType(event.candidate);
    if (Object.prototype.hasOwnProperty.call(counts, type)) counts[type] += 1;
    else counts.unknown += 1;
    if (type === "srflx" && firstSrflxMs === null) {
      firstSrflxMs = performance.now() - startedAt;
    }
  };

  try {
    pc.createDataChannel("stun-probe");
    await pc.setLocalDescription(await pc.createOffer());
    await waitForGatherEnd(pc, timeoutMs + 500);
  } finally {
    try {
      pc.close();
    } catch {
      /* ignore */
    }
  }

  const gatherMs = performance.now() - startedAt;
  return {
    id: `stun.${server}`,
    ok: counts.srflx > 0,
    gatherMs: round1(gatherMs),
    detail: {
      server,
      srflx: counts.srflx,
      host: counts.host,
      prflx: counts.prflx,
      relay: counts.relay,
      unknown: counts.unknown,
      firstSrflxMs: firstSrflxMs === null ? null : round1(firstSrflxMs),
      timeoutMs,
      note: "只记录 candidate 类型计数与耗时，不记录任何地址/IP",
    },
  };
}

async function runStunFailureFallback() {
  const startedAt = performance.now();
  const webrtcAvailable = detectWebrtc();
  const pc = new RTCPeerConnection({ iceServers: UNREACHABLE_STUN.map((urls) => ({ urls })) });
  let srflx = 0;
  pc.onicecandidate = (event) => {
    if (event.candidate && candidateType(event.candidate) === "srflx") srflx += 1;
  };

  try {
    pc.createDataChannel("fallback-probe");
    await pc.setLocalDescription(await pc.createOffer());
    await waitForGatherEnd(pc, POLICY.stunGatherTimeoutMs + 500);
  } finally {
    try {
      pc.close();
    } catch {
      /* ignore */
    }
  }

  const gatherEndedMs = performance.now() - startedAt;

  // 用与 src/policy.ts 同语义的状态机走一遍：idle →(open_panel) signaling →(8s ice_timeout) relay。
  let transition = reduceTransportState("idle", { type: "open_panel" });
  const transitions = [{ at: 0, state: transition.state, reason: transition.reason }];
  let relayAtMs = null;
  const hardDeadline = startedAt + POLICY.relayFallbackMs + 2_000;
  while (performance.now() < hardDeadline) {
    const elapsed = performance.now() - startedAt;
    if (elapsed >= POLICY.relayFallbackMs) {
      transition = reduceTransportState(transition.state, { type: "ice_timeout" });
      transitions.push({ at: round1(elapsed), state: transition.state, reason: transition.reason });
      relayAtMs = round1(elapsed);
      break;
    }
    await sleep(50);
  }

  return {
    id: "fallback.stun_all_fail",
    ok:
      srflx === 0 &&
      webrtcAvailable &&
      relayAtMs !== null &&
      transition.state === "relay" &&
      transition.reason === "ice_timeout_8s" &&
      relayAtMs >= POLICY.relayFallbackMs &&
      relayAtMs <= POLICY.relayFallbackMs + 1_000,
    ms: round1(performance.now() - startedAt),
    detail: {
      scenario: "3 组 TEST-NET 不可达 STUN（模拟 NAT/UDP 全失败）+ 8s 状态机回退",
      srflx,
      gatherEndedMs: round1(gatherEndedMs),
      relayAtMs,
      finalState: transition.state,
      reason: transition.reason,
      transitions,
      relayFallbackMs: POLICY.relayFallbackMs,
    },
  };
}

async function runWebrtcDisabledFallback() {
  const savedPc = globalThis.RTCPeerConnection;
  const savedDc = globalThis.RTCDataChannel;
  const startedAt = performance.now();
  try {
    globalThis.RTCPeerConnection = undefined;
    globalThis.RTCDataChannel = undefined;
    const webrtcAvailable = detectWebrtc();
    const decision = decideTransport({
      webrtcAvailable,
      relayOnly: false,
      p2pConnected: false,
      startedAtMs: startedAt,
      nowMs: performance.now(),
    });
    return {
      id: "fallback.webrtc_disabled",
      ok: webrtcAvailable === false && decision.transport === "relay" && decision.reason === "webrtc_unavailable",
      ms: round1(performance.now() - startedAt),
      detail: {
        webrtcAvailable,
        transport: decision.transport,
        reason: decision.reason,
        relayAtMs: round1(decision.elapsedMs),
        note: "临时把 RTCPeerConnection/RTCDataChannel 置空，验证能力探测分支",
      },
    };
  } finally {
    globalThis.RTCPeerConnection = savedPc;
    globalThis.RTCDataChannel = savedDc;
  }
}

async function safeCheck(id, fn) {
  try {
    return await fn();
  } catch (error) {
    return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function setProgress(text) {
  const node = document.getElementById("progress");
  if (node) node.textContent = text;
}

async function postResults(results) {
  const body = JSON.stringify(results);
  try {
    const response = await fetch("/__results", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (response.ok) return "post";
  } catch {
    /* fall through */
  }
  try {
    const response = await fetch(`/__results?data=${encodeURIComponent(body)}`, { method: "GET" });
    if (response.ok) return "query";
  } catch {
    /* fall through */
  }
  return "none";
}

export async function runAll() {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const checks = [];

  setProgress("1/6 loopback DataChannel…");
  checks.push(await safeCheck("loopback.datachannel", runLoopback));

  let index = 0;
  for (const server of POLICY.stunServers) {
    index += 1;
    setProgress(`STUN ${index}/3 ${server}…`);
    checks.push(await safeCheck(`stun.${server}`, () => probeStun(server)));
  }

  setProgress("STUN 全失败回退 8s…");
  checks.push(await safeCheck("fallback.stun_all_fail", runStunFailureFallback));
  setProgress("WebRTC 禁用回退…");
  checks.push(await safeCheck("fallback.webrtc_disabled", runWebrtcDisabledFallback));

  const passed = checks.filter((check) => check.ok === true).length;
  const results = {
    spike: "t31-m0-webrtc",
    contract: "1.0.0",
    browser: navigator.userAgent,
    startedAt,
    durationMs: round1(performance.now() - t0),
    policy: POLICY,
    checks,
    summary: { total: checks.length, passed, failed: checks.length - passed },
    delivery: null,
  };

  window.__SPIKE_RESULTS__ = results;
  results.delivery = await postResults(results);
  setProgress(`完成：${passed}/${checks.length} 通过（delivery=${results.delivery}）`);
  return results;
}

window.runSpike = runAll;

window.onerror = (message, source, line) => {
  const payload = { error: String(message), source: String(source), line };
  fetch("/__error", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
  return false;
};
