// Item #138: billiards and hello-world stay in the repository but must never
// reach release assets. These tests lock the packaging scope so a future edit
// cannot quietly re-add them to a published release.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RELEASE_EXCLUDED_PLUGINS } from "../scripts/release-layout.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...segments) => readFileSync(join(root, ...segments), "utf8");

const packScript = read("scripts", "pack-plugins.ps1");
const releaseScript = read("scripts", "release.mjs");

test("发版排除清单只含 billiards 与 hello-world，且源码仍在仓库里", () => {
  assert.deepEqual(RELEASE_EXCLUDED_PLUGINS, ["billiards", "hello-world"]);
  for (const id of RELEASE_EXCLUDED_PLUGINS) {
    assert.ok(
      existsSync(join(root, "examples", "plugins", id, "plugin.json")),
      `examples/plugins/${id}/plugin.json 必须保留，只排除发版资产`,
    );
  }
});

test("pack-plugins.ps1 默认排除 billiards/hello-world，可用 -IncludeExcluded 打全量", () => {
  assert.match(packScript, /\[string\[\]\]\$Exclude\s*=\s*@\("billiards",\s*"hello-world"\)/);
  assert.match(packScript, /\[switch\]\$IncludeExcluded/);
  // -File 模式把 "a,b" 当整串传进来，脚本内部必须再拆一次。
  assert.match(packScript, /\$_ -split ','/);
  assert.match(packScript, /if \(-not \$IncludeExcluded\)/);
  assert.match(packScript, /\$skip -contains \$_\.Name\.ToLowerInvariant\(\)/);
});

test("release.mjs 显式传排除清单，并在打包后大小写不敏感地断言没有残留", () => {
  assert.match(releaseScript, /RELEASE_EXCLUDED_PLUGINS/);
  assert.match(releaseScript, /"-Exclude",\s*\n\s*RELEASE_EXCLUDED_PLUGINS\.join\(","\),/);
  assert.match(releaseScript, /const blocked = `\$\{excluded\}\.zip`\.toLowerCase\(\)/);
  assert.match(releaseScript, /pluginZips\.some\(\(name\) => name\.toLowerCase\(\) === blocked\)/);
  assert.match(releaseScript, /must not ship with \$\{tag\} \(Item #138\)/);
  assert.match(releaseScript, /No plugin zips were produced/);
});

test("发版文档写清插件范围边界（Item #138）", () => {
  for (const doc of ["docs/local-build-deploy-sop.md", "docs/release-checklist.md", "docs/plugins.md"]) {
    const text = read(...doc.split("/"));
    assert.match(text, /billiards/, `${doc} 未提及 billiards 排除`);
    assert.match(text, /hello-world/, `${doc} 未提及 hello-world 排除`);
  }
  assert.match(read("docs", "release-checklist.md"), /Item #138/);
});

test(
  "pack-plugins.ps1 实跑：默认 6 个 zip，-IncludeExcluded 才会多出被排的两个",
  { skip: process.platform !== "win32" ? "PowerShell 只在 Windows 上可跑" : false },
  () => {
    const out = mkdtempSync(join(tmpdir(), "maltese-plugins-scope-"));
    const all = `${out}-all`;
    try {
      const runPack = (target, extra = []) =>
        spawnSync(
          "powershell",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "pack-plugins.ps1"), "-OutputDir", target, ...extra],
          { cwd: root, encoding: "utf8", timeout: 120_000 },
        );

      const scoped = runPack(out);
      assert.equal(scoped.status, 0, scoped.stderr);
      const scopedZips = readdirSync(out).filter((name) => name.endsWith(".zip")).sort();
      assert.deepEqual(scopedZips, [
        "douyin-open-cli.zip",
        "orca-monitor.zip",
        "relation.zip",
        "relationship.zip",
        "sticker-pack.zip",
        "video-automation.zip",
      ]);

      const unrestricted = runPack(all, ["-IncludeExcluded"]);
      assert.equal(unrestricted.status, 0, unrestricted.stderr);
      const allZips = readdirSync(all).filter((name) => name.endsWith(".zip")).sort();
      assert.ok(allZips.includes("billiards.zip"), "本地全量打包仍应能打出 billiards.zip");
      assert.ok(allZips.includes("hello-world.zip"), "本地全量打包仍应能打出 hello-world.zip");
      assert.equal(allZips.length, scopedZips.length + 2);

      // release.mjs 走的正是 `-File ... -Exclude billiards,hello-world` 这条逗号串路径；
      // 复用同一个目录时旧 zip 必须被清理掉。
      const reuse = runPack(all, ["-Exclude", "billiards,hello-world"]);
      assert.equal(reuse.status, 0, reuse.stderr);
      const reuseZips = readdirSync(all).filter((name) => name.endsWith(".zip")).sort();
      assert.deepEqual(reuseZips, scopedZips);
    } finally {
      rmSync(out, { recursive: true, force: true });
      rmSync(all, { recursive: true, force: true });
    }
  },
);
