import test from "node:test";
import assert from "node:assert/strict";
import { createProactiveTryController, sendProactiveTry, PROACTIVE_TRY_EVENT } from "../src/proactiveTry.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test("DOM and Tauri requests use exactly one transport", async () => {
  for (const [tauri, label, expected] of [[false, "main", "dom"], [true, "main", "dom"], [true, "settings-retry-1", "main"]]) {
    const events = [];
    await sendProactiveTry({ isTauri: tauri, label, emit: async (target, event) => events.push([target, event]), dispatch: (event) => events.push(["dom", event]) });
    assert.deepEqual(events, [[expected, PROACTIVE_TRY_EVENT]]);
  }
});
test("collapse converges before tick and duplicate requests are suppressed", async () => {
  let collapsed = false, ticks = 0, collapses = 0;
  const controller = createProactiveTryController({ collapse: () => { collapses++; }, isCollapsed: () => collapsed, tick: async () => { ticks++; }, onError: assert.fail });
  const first = controller.run();
  await controller.run();
  assert.equal(ticks, 0);
  collapsed = true;
  await first;
  await controller.run();
  assert.equal(collapses, 1);
  assert.equal(ticks, 1);
  controller.dispose();
});
test("timeout reports failure and dispose cancels pending work", async () => {
  let errors = 0, ticks = 0;
  const options = { collapse() {}, isCollapsed: () => false, tick: async () => { ticks++; }, onError: () => { errors++; }, timeoutMs: 30 };
  const a = createProactiveTryController(options);
  await a.run();
  assert.equal(errors, 1);
  const b = createProactiveTryController(options);
  const pending = b.run();
  await delay(5);
  b.dispose();
  await pending;
  assert.equal(errors, 1);
  assert.equal(ticks, 0);
});

test("manual tick retains hourly and zero-level guards", async () => {
  const { proactivePlan, overHourlyLimit, recordSpeakTime } = await import("../src/proactiveChat.ts");
  const { readFileSync } = await import("node:fs");
  const map = new Map();
  globalThis.window = { localStorage: { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) } };
  const plan = proactivePlan(10);
  assert.equal(proactivePlan(0).level, 0);
  assert.equal(overHourlyLimit(plan), false);
  recordSpeakTime();
  assert.equal(overHourlyLimit(plan), true);
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const tick = app.slice(app.indexOf("const tick = async (force = false)"), app.indexOf("let kind =", app.indexOf("const tick = async (force = false)")));
  assert.match(tick, /if \(overHourlyLimit\(plan, now\)\) return/);
  assert.match(tick, /if \(plan\.level <= 0\) return/);
  assert.match(app, /recordProactiveSpeech\(line, loadProactiveChatLogSettings\(\)\)/);
  delete globalThis.window;
});
