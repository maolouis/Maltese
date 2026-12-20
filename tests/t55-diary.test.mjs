import test from "node:test";
import assert from "node:assert/strict";
import { recentDiaryEvents } from "../src/diaryEvents.ts";
import { shouldResetPage } from "../src/tabPreferences.ts";

for (const count of [0, 1, 120, 500, 550]) {
  test(`diary selects ${count} events`, () => {
    const events = Array.from({ length: count }, (_, i) => ({ id: String(i), date: "", at: i, kind: "pet", text: String(i), source: i === count - 1 ? "proactive" : undefined }));
    const before = events.slice();
    const visible = recentDiaryEvents(events, 500);
    assert.equal(visible.length, Math.min(count, 500));
    assert.deepEqual(events, before);
    if (count) { assert.equal(visible[0].id, String(count - 1)); assert.equal(visible[0].source, "proactive"); }
  });
}

test("diary sorts by time and keeps equal timestamps stable", () => {
  const events = [3, 8, 8, 1, 5].map((at, i) => ({ id: String(i), date: "", at, kind: "todo", text: "x" }));
  assert.deepEqual(recentDiaryEvents(events, 500).map((event) => event.id), ["1", "2", "4", "0", "3"]);
});

test("diary remains open while tabs or plugin catalog change", () => {
  assert.equal(shouldResetPage("diary", [], { catalogLoaded: false }), false);
  assert.equal(shouldResetPage("diary", [{ id: "plugins", kind: "builtin", label: "Plugins" }], { catalogLoaded: true }), false);
});
