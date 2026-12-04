import test from "node:test";
import assert from "node:assert/strict";

import {
  LIMITS,
  NETWORK_ACTIONS,
  cleanStatusText,
  classifyPresenceField,
  validateDataChannelMessage,
  validatePetPresence,
} from "../src/contracts.ts";

const NOW = 1_760_000_000_000;
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const RELATION = "33333333-3333-4333-8333-333333333333";

function full(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    account_id: ACCOUNT,
    display_name: "Lewis",
    character_id: "xiaobai",
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 4, focus: 3 },
    sleep_mode: null,
    status_text: "写代码中",
    updated_at: NOW / 1000,
    seq: 1024,
    ...overrides,
  };
}

function put(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    relation_id: RELATION,
    seq: 7,
    character_id: "xiaobai",
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 4, focus: 3 },
    sleep_mode: null,
    status_text: "写代码中",
    ...overrides,
  };
}

function datachannel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 7,
    online: true,
    action: "working",
    vitals: { energy: 3, mood: 4, bond: 4, focus: 3 },
    sleep_mode: null,
    status_text: "写代码中",
    ts: NOW,
    ...overrides,
  };
}

test("full 正例：canonical PetPresence 完整通过", () => {
  const result = validatePetPresence(full(), { mode: "full", now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, full());
  assert.equal(result.cleaned.statusTextTruncated, false);
});

test("put 正例：客户端 PUT 体（不含 account_id/display_name/updated_at）", () => {
  const result = validatePetPresence(put(), { mode: "put", now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.relation_id, RELATION);
  assert.equal("account_id" in result.value, false);
});

test("datachannel 正例：PresenceSignal（不含 character_id / account）", () => {
  const result = validatePetPresence(datachannel(), { mode: "datachannel", now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.seq, 7);
  assert.equal("character_id" in result.value, false);
});

test("十二个网络动作枚举全部接受", () => {
  assert.equal(NETWORK_ACTIONS.length, 12);
  for (const action of NETWORK_ACTIONS) {
    const result = validatePetPresence(full({ action }), { mode: "full", now: NOW });
    assert.equal(result.ok, true, `${action} 应被接受`);
  }
});

test("负例：未知动作（sleep / chat / 原始 PetState）→ 400", () => {
  for (const action of ["sleep", "chat", "pat", "spin"]) {
    const result = validatePetPresence(full({ action }), { mode: "full", now: NOW });
    assert.equal(result.ok, false, `${action} 应被拒绝`);
  }
});

test("负例：未知字段 → 400 unknown_field（三种模式都拒绝）", () => {
  const fullResult = validatePetPresence(full({ mood: "happy" }), { mode: "full", now: NOW });
  const putResult = validatePetPresence(put({ energy_level: 3 }), { mode: "put", now: NOW });
  const datachannelResult = validatePetPresence(datachannel({ character_id: "xiaobai" }), {
    mode: "datachannel",
    now: NOW,
  });
  const cases = [
    ["full", fullResult],
    ["put", putResult],
    ["datachannel", datachannelResult],
  ] as const;
  for (const [mode, result] of cases) {
    assert.equal(result.ok, false, mode);
    if (result.ok) continue;
    assert.ok(result.issues.some((issue) => issue.code === "unknown_field"), mode);
  }
});

test("负例：敏感字段清单全部拦截（message/text/chat/todo/title/path/window/token）", () => {
  const sensitive = [
    "message",
    "text",
    "chat",
    "chat_text",
    "todo",
    "todo_title",
    "title",
    "path",
    "window",
    "window_x",
    "clipboard_text",
    "notification_body",
    "token",
  ];
  for (const field of sensitive) {
    const result = validatePetPresence(full({ [field]: "leak" }), { mode: "full", now: NOW });
    assert.equal(result.ok, false, `${field} 应被拦截`);
    if (result.ok) continue;
    const match = result.issues.find((issue) => issue.field === field);
    assert.equal(match?.code, "sensitive_field", `${field} 错误码`);
  }
});

test("白名单分类：status_text 豁免，window_x/todo_title 命中敏感", () => {
  assert.equal(classifyPresenceField("status_text", "full"), "allowed");
  assert.equal(classifyPresenceField("window_x", "full"), "sensitive");
  assert.equal(classifyPresenceField("todo_title", "full"), "sensitive");
  assert.equal(classifyPresenceField("mood", "full"), "unknown");
  assert.equal(classifyPresenceField("character_id", "put"), "allowed");
  assert.equal(classifyPresenceField("account_id", "put"), "unknown");
});

test("vitals：缺项 / 越界 / 非整数 / 嵌套未知字段 → 400", () => {
  const cases: Array<Record<string, unknown>> = [
    { energy: 3, mood: 4, bond: 4 },
    { energy: 3, mood: 4, bond: 4, focus: 6 },
    { energy: 3, mood: 4, bond: 4, focus: 2.5 },
    { energy: 3, mood: 4, bond: 4, focus: 3, today: 5 },
    { energy: 3, mood: 4, bond: 4, focus: 3, chat: "x" },
  ];
  for (const vitals of cases) {
    const result = validatePetPresence(full({ vitals }), { mode: "full", now: NOW });
    assert.equal(result.ok, false, JSON.stringify(vitals));
  }
  const nestedSensitive = validatePetPresence(
    full({ vitals: { energy: 3, mood: 4, bond: 4, focus: 3, message: "x" } }),
    { mode: "full", now: NOW },
  );
  assert.equal(nestedSensitive.ok, false);
  if (nestedSensitive.ok) return;
  assert.ok(nestedSensitive.issues.some((issue) => issue.field === "vitals.message" && issue.code === "sensitive_field"));
});

test("sleep_mode：null / manual / idle 接受，布尔与其它值拒绝", () => {
  for (const value of [null, "manual", "idle"]) {
    const result = validatePetPresence(full({ sleep_mode: value }), { mode: "full", now: NOW });
    assert.equal(result.ok, true, String(value));
  }
  for (const value of [false, true, "sleep", "auto"]) {
    const result = validatePetPresence(full({ sleep_mode: value }), { mode: "full", now: NOW });
    assert.equal(result.ok, false, String(value));
    if (result.ok) continue;
    assert.ok(result.issues.some((issue) => issue.field === "sleep_mode"));
  }
});

test("display_name：1-24 字符，控制字符与超长拒绝", () => {
  assert.equal(validatePetPresence(full({ display_name: "A" }), { mode: "full", now: NOW }).ok, true);
  assert.equal(
    validatePetPresence(full({ display_name: "A".repeat(24) }), { mode: "full", now: NOW }).ok,
    true,
  );
  assert.equal(
    validatePetPresence(full({ display_name: "A".repeat(25) }), { mode: "full", now: NOW }).ok,
    false,
  );
  assert.equal(
    validatePetPresence(full({ display_name: "A\nB" }), { mode: "full", now: NOW }).ok,
    false,
  );
});

test("status_text 清洗：链接与 HTML 被移除，换行折叠", () => {
  const linked = validatePetPresence(
    full({ status_text: "看 https://example.com/a 的文档" }),
    { mode: "full", now: NOW },
  );
  assert.equal(linked.ok, true);
  if (!linked.ok) return;
  assert.equal(linked.value.status_text, "看 的文档");
  assert.equal(linked.cleaned.statusTextRemovedLink, true);

  const html = validatePetPresence(full({ status_text: "<b>hi</b>\n\n 你好" }), {
    mode: "full",
    now: NOW,
  });
  assert.equal(html.ok, true);
  if (!html.ok) return;
  assert.equal(html.value.status_text, "hi 你好");
  assert.equal(html.cleaned.statusTextRemovedHtml, true);

  assert.equal(cleanStatusText("ＡＢＣ１２３").text, "ABC123");
});

test("status_text 超长按 code point 截到 40 字（emoji 只算 1 字）", () => {
  const result = validatePetPresence(full({ status_text: "🐶".repeat(41) }), {
    mode: "full",
    now: NOW,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(Array.from(result.value.status_text ?? "").length, LIMITS.statusTextChars);
  assert.equal(result.cleaned.statusTextTruncated, true);
  assert.equal(result.value.status_text, "🐶".repeat(40));
});

test("status_text 恰好 40 字不截断", () => {
  const text = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
  assert.equal(Array.from(text).length, 40);
  const result = validatePetPresence(full({ status_text: text }), { mode: "full", now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.cleaned.statusTextTruncated, false);
  assert.equal(result.value.status_text, text);
});

test("status_text 清洗后为空 → 400 invalid_format（不静默吞字段）", () => {
  const result = validatePetPresence(full({ status_text: " \n\u200b " }), {
    mode: "full",
    now: NOW,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(
    result.issues.some((issue) => issue.field === "status_text" && issue.code === "invalid_format"),
  );
});

test("updated_at / ts / seq 越界 → 400", () => {
  const cases: Array<[string, unknown]> = [
    ["updated_at", NOW / 1000 + 3_600],
    ["updated_at", "1760000000"],
    ["seq", -1],
    ["seq", 2_147_483_648],
  ];
  for (const [field, value] of cases) {
    const result = validatePetPresence(full({ [field]: value }), { mode: "full", now: NOW });
    assert.equal(result.ok, false, `${field}=${String(value)}`);
  }
  const tsOut = validatePetPresence(datachannel({ ts: NOW + 10 * 60_000 }), {
    mode: "datachannel",
    now: NOW,
  });
  assert.equal(tsOut.ok, false);
});

test("必填字段缺失：full 缺 4 项即 400，put 缺 relation_id 即 400", () => {
  const fullMissing = validatePetPresence(
    { seq: 1, online: true, action: "idle" },
    { mode: "full", now: NOW },
  );
  assert.equal(fullMissing.ok, false);
  if (fullMissing.ok) return;
  assert.ok(fullMissing.issues.filter((issue) => issue.code === "missing_field").length >= 6);

  const putBody = put();
  delete putBody["relation_id"];
  const putMissing = validatePetPresence(putBody, {
    mode: "put",
    now: NOW,
  });
  assert.equal(putMissing.ok, false);
  if (putMissing.ok) return;
  assert.ok(putMissing.issues.some((issue) => issue.field === "relation_id"));
});

test("非对象载荷 → 400 invalid_body", () => {
  for (const value of [null, [], "string", 42, true]) {
    const result = validatePetPresence(value, { mode: "full", now: NOW });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.issues[0]?.code, "invalid_body");
  }
});

test("DataChannel：合法 presence 消息通过并保留 t", () => {
  const message = { t: "presence", ...datachannel() };
  const result = validateDataChannelMessage(message, 400, { now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.t, "presence");
});

test("DataChannel：未知 t 丢弃（drop），不关闭通道", () => {
  for (const t of ["chat", "message", "presence_v2", ""]) {
    const result = validateDataChannelMessage({ t, text: "x" }, 100, { now: NOW });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.action, "drop");
    assert.equal(result.reason, "unknown_type");
  }
});

test("DataChannel：单条 >2KB 关闭通道", () => {
  const result = validateDataChannelMessage({ t: "bye" }, LIMITS.datachannelMessageBytes + 1, {
    now: NOW,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.action, "close");
  assert.equal(result.reason, "too_large");
});

test("DataChannel：presence 字段不合法 → 关闭通道并回退 relay", () => {
  const result = validateDataChannelMessage(
    { t: "presence", seq: 1, online: true, action: "chat", vitals: {}, sleep_mode: null, ts: NOW },
    100,
    { now: NOW },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.action, "close");
  assert.equal(result.reason, "invalid_presence");
});

test("DataChannel：ping/pong 只允许 t+ts；bye 只允许 t", () => {
  assert.equal(validateDataChannelMessage({ t: "ping", ts: NOW }, 40, { now: NOW }).ok, true);
  assert.equal(
    validateDataChannelMessage({ t: "ping", ts: NOW, payload: "x" }, 40, { now: NOW }).ok,
    false,
  );
  assert.equal(validateDataChannelMessage({ t: "bye" }, 20, { now: NOW }).ok, true);
  assert.equal(validateDataChannelMessage({ t: "bye", reason: "x" }, 20, { now: NOW }).ok, false);
});
