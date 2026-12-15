import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const lib = fs.readFileSync("src-tauri/src/lib.rs", "utf8");

test("startup pinned-window restore is dispatched off the Tauri main thread", () => {
  assert.match(lib, /spawn_blocking\(move \|\| \{\s*pinned_window::restore_on_startup\(&startup_app\);/s);
  assert.doesNotMatch(lib, /build_tray\(app\)\?;\s*pinned_window::restore_on_startup\(app\.handle\(\)\);/s);
});

