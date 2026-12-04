import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// 这两个文件里带 #[cfg(test)] 的单测夹具（假的 C:\Users\... 路径），
// 最终不会编进发布产物；其余源码一律不许出现本机路径。
const SKIP_FILES = new Set([
  "src-tauri/src/doubao_acp.rs",
  "src-tauri/src/paths.rs",
  "src-tauri/src/startup_env.rs",
]);
const FORBIDDEN = [/F:\\+Strata/i, /C:\\+Users\\+Administrator/i, /C:\/+Users\/+Administrator/i];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx|rs)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

test("发布源码不写死本机 Strata 路径或 Administrator 用户目录", () => {
  const offenders = [];
  for (const base of ["src", "src-tauri/src"]) {
    for (const file of walk(join(root, base))) {
      const rel = relative(root, file).split("\\").join("/");
      if (SKIP_FILES.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const rule of FORBIDDEN) {
        if (rule.test(text)) offenders.push(`${rel}: ${rule}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
