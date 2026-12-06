import test from "node:test";
import assert from "node:assert/strict";

import {
  LIMITS,
  SIGNAL_FIELDS,
  SIGNAL_KINDS,
  classifySignalField,
  signalPayloadLimit,
  utf8Bytes,
  validateSignalEnvelope,
} from "../src/contracts.ts";

const NOW = 1_760_000_000_000;
const SESSION = "22222222-2222-4222-8222-222222222222";

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "ice",
    payload: "candidate:1 1 udp 2122260223 192.0.2.1 54400 typ host",
    seq: 3,
    ...overrides,
  };
}

function validate(input: Record<string, unknown>, requestBytes = 1024) {
  return validateSignalEnvelope(input, requestBytes, { sessionId: SESSION, now: NOW });
}

test("正例：合法 ICE 信令通过，TTL 强制 120，session 来自路径", () => {
  const result = validate(envelope());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.ttl_seconds, 120);
  assert.equal(result.value.session_id, SESSION);
  assert.equal(result.value.kind, "ice");
});

test("kind 白名单为 offer/answer/ice/bye，其它值 400", () => {
  assert.deepEqual([...SIGNAL_KINDS], ["offer", "answer", "ice", "bye"]);
  for (const kind of ["offer", "answer", "ice", "bye"]) {
    assert.equal(validate(envelope({ kind, payload: "x" })).ok, true, kind);
  }
  for (const kind of ["sdp", "candidate", "chat"]) {
    const result = validate(envelope({ kind, payload: "x" }));
    assert.equal(result.ok, false, kind);
  }
});

test("边界：SDP 恰好 8192B 通过，8193B → 413", () => {
  const atLimit = "a".repeat(LIMITS.sdpBytes);
  assert.equal(utf8Bytes(atLimit), 8192);
  assert.equal(validate(envelope({ kind: "offer", payload: atLimit }), 9000).ok, true);

  const tooLarge = validate(envelope({ kind: "offer", payload: "a".repeat(LIMITS.sdpBytes + 1) }), 9000);
  assert.equal(tooLarge.ok, false);
  if (tooLarge.ok) return;
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.issues[0]?.code, "payload_too_large");
});

test("边界：ICE 恰好 2048B 通过，2049B → 413", () => {
  assert.equal(validate(envelope({ payload: "b".repeat(LIMITS.iceBytes) }), 3000).ok, true);

  const tooLarge = validate(envelope({ payload: "b".repeat(LIMITS.iceBytes + 1) }), 3000);
  assert.equal(tooLarge.ok, false);
  if (tooLarge.ok) return;
  assert.equal(tooLarge.status, 413);
});

test("bye：可省略 payload；带 2049B 也按 2KB 上限 413", () => {
  const empty = validate({ kind: "bye", seq: 1 });
  assert.equal(empty.ok, true);

  const tooLarge = validate({ kind: "bye", seq: 1, payload: "x".repeat(2_049) }, 4096);
  assert.equal(tooLarge.ok, false);
  if (tooLarge.ok) return;
  assert.equal(tooLarge.status, 413);
  assert.equal(signalPayloadLimit("bye"), 2048);
});

test("offer/answer/ice 缺 payload → 400 missing_field", () => {
  for (const kind of ["offer", "answer", "ice"]) {
    const result = validate({ kind, seq: 1 });
    assert.equal(result.ok, false, kind);
    if (result.ok) continue;
    assert.ok(result.issues.some((issue) => issue.field === "payload" && issue.code === "missing_field"));
  }
});

test("中文 payload 按 UTF-8 字节计算（不是字符数）", () => {
  const result = validate(envelope({ payload: "中".repeat(700) }), 4096); // 2100B > 2048
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 413);
});

test("总请求 > 16KB → 413（先于字段校验）", () => {
  for (const bytes of [LIMITS.requestBytes + 1, 20_000]) {
    const result = validate(envelope(), bytes);
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.status, 413);
    assert.equal(result.issues[0]?.field, "$");
  }
});

test("边界：总请求恰好 16KB 允许通过", () => {
  assert.equal(validate(envelope(), LIMITS.requestBytes).ok, true);
});

test("负例：未知字段 → 400 unknown_field；body 不允许覆盖 session_id", () => {
  const unknown = validate(envelope({ nickname: "x" }));
  assert.equal(unknown.ok, false);
  if (unknown.ok) return;
  assert.ok(unknown.issues.some((issue) => issue.field === "nickname" && issue.code === "unknown_field"));

  const spoof = validate(envelope({ session_id: "44444444-4444-4444-8444-444444444444" }));
  assert.equal(spoof.ok, false);
  if (spoof.ok) return;
  assert.ok(spoof.issues.some((issue) => issue.field === "session_id" && issue.code === "unknown_field"));
});

test("负例：敏感字段（message / chat_text / clipboard / token）→ 400 sensitive_field", () => {
  for (const field of ["message", "chat_text", "clipboard", "todo", "window", "token"]) {
    const result = validate(envelope({ [field]: "x" }));
    assert.equal(result.ok, false, `${field} 应被拦截`);
    if (result.ok) continue;
    assert.ok(result.issues.some((issue) => issue.code === "sensitive_field"), `${field} 错误码`);
  }
  assert.equal(classifySignalField("payload"), "allowed");
  assert.equal(classifySignalField("message"), "sensitive");
});

test("负例：ttl_seconds 不可协商（60 → 400）", () => {
  const result = validate(envelope({ ttl_seconds: 60 }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 400);
  assert.ok(result.issues.some((issue) => issue.field === "ttl_seconds" && issue.code === "out_of_range"));
  assert.equal(validate(envelope({ ttl_seconds: 120 })).ok, true);
});

test("负例：seq / payload 类型 / session id 非法 → 400", () => {
  assert.equal(validate(envelope({ seq: -1 })).ok, false);
  assert.equal(validate(envelope({ seq: 2_147_483_648 })).ok, false);
  assert.equal(validate(envelope({ seq: 1.5 })).ok, false);
  assert.equal(validate(envelope({ payload: 42 })).ok, false);
  const badSession = validateSignalEnvelope(envelope(), 100, { sessionId: "abc", now: NOW });
  assert.equal(badSession.ok, false);
  if (badSession.ok) return;
  assert.ok(badSession.issues.some((issue) => issue.field === "session_id"));
});

test("白名单字段集合固定为 4 个（session 走路径）", () => {
  assert.deepEqual([...SIGNAL_FIELDS], ["kind", "seq", "payload", "ttl_seconds"]);
});

test("非对象/数组载荷 → 400 invalid_body", () => {
  for (const value of [null, [], "x", 1]) {
    const result = validateSignalEnvelope(value, 10, { sessionId: SESSION, now: NOW });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.issues[0]?.code, "invalid_body");
  }
});
