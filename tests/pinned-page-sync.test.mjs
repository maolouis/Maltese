import assert from "node:assert/strict";
import test from "node:test";
import { comparePinnedPageVersion, isPinnedPageVersionNewer } from "../src/pinnedPageSync.ts";

test("pinned page versions are monotonic by generation then updatedAt", () => {
  assert.equal(comparePinnedPageVersion({ generation: 4, updatedAt: "2026-12-14T01:00:00Z" }, { generation: 3 }), 1);
  assert.equal(comparePinnedPageVersion({ generation: 4, updatedAt: "2026-12-14T01:00:00Z" }, { generation: 4, updatedAt: "2026-12-14T00:00:00Z" }), 1);
  assert.equal(comparePinnedPageVersion({ generation: 4, updatedAt: "2026-12-14T01:00:00Z" }, { generation: 4, updatedAt: "2026-12-14T01:00:00Z" }), 0);
  assert.equal(comparePinnedPageVersion({ generation: 2 }, { generation: 4 }), -1);
});

test("late equal or older pinned page events are rejected", () => {
  const current = { generation: 9, updatedAt: "2026-12-14T01:00:00Z" };
  assert.equal(isPinnedPageVersionNewer({ generation: 8, updatedAt: "2026-12-14T02:00:00Z" }, current), false);
  assert.equal(isPinnedPageVersionNewer({ generation: 9, updatedAt: "2026-12-14T01:00:00Z" }, current), false);
  assert.equal(isPinnedPageVersionNewer({ generation: 10, updatedAt: "2026-12-14T00:00:00Z" }, current), true);
});

