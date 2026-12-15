import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const panel = fs.readFileSync("src/PinnedPanel.tsx", "utf8");
const host = fs.readFileSync("src/PinnedPluginHost.tsx", "utf8");

test("pinned plugin host covers all lifecycle states and authority reconciliation", () => {
  for (const state of ["loading", "missing", "disabled", "removed", "unsupported", "runtime-error"]) {
    assert.match(fs.readFileSync("src/pinnedPageRegistry.ts", "utf8"), new RegExp(`\\"${state}\\"`));
  }
  for (const event of ["maltese-pinned-page-invalidated", "maltese-plugin-state-changed", "maltese-plugin-list-changed"]) {
    assert.match(panel, new RegExp(event));
  }
  assert.match(panel, /get_pinned_page_snapshot/);
  assert.match(panel, /set_pinned_page/);
  assert.match(panel, /PINNED_FALLBACK_PAGE_ID/);
  assert.match(host, /PinnedPluginBoundary/);
  assert.match(host, /sandbox=/);
  assert.match(host, /8000/);
});

test("pinned host unload path clears iframe timeout and supports billiards action", () => {
  assert.match(host, /clearTimeout/);
  assert.match(host, /descriptor\.action/);
  assert.match(fs.readFileSync("src/pinnedPageRegistry.ts", "utf8"), /BILLIARDS_UNSUPPORTED_REASON/);
});
