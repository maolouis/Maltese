// T-71 hotfix / Item #138：官方宿主插件改为随包 Preset 预置分发，不再产出本地安装 zip。
// billiards / hello-world 与退役 ID relationship 永不进入预置输出或发版资产。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RELEASE_EXCLUDED_PLUGINS, RELEASE_RETIRED_PLUGINS } from "../scripts/release-layout.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...segments) => readFileSync(join(root, ...segments), "utf8");

const packScript = read("scripts", "pack-plugins.ps1");
const releaseScript = read("scripts", "release.mjs");

const EXPECTED_PRESET_IDS = ["douyin-minigames", "douyin-open-cli", "orca-monitor", "relation", "sticker-pack", "video-automation"];

test("Item #138 排除清单与退役清单固定，示例源码仍保留在仓库中", () => {
  assert.deepEqual(RELEASE_EXCLUDED_PLUGINS, ["billiards", "hello-world"]);
  assert.deepEqual(RELEASE_RETIRED_PLUGINS, ["relationship"]);
  for (const id of [...RELEASE_EXCLUDED_PLUGINS, ...RELEASE_RETIRED_PLUGINS]) {
    assert.ok(
      existsSync(join(root, "examples", "plugins", id, "plugin.json")),
      `examples/plugins/${id}/plugin.json 必须保留，只排除发版预置`,
    );
  }
});

test("pack-plugins.ps1 只准备预置目录与基线，不打 zip，-IncludeExcluded 直接报错", () => {
  assert.doesNotMatch(packScript, /Compress-Archive/);
  assert.match(
    packScript,
    /\$PRESET_PLUGIN_IDS\s*=\s*@\("video-automation",\s*"relation",\s*"orca-monitor",\s*"douyin-open-cli",\s*"sticker-pack",\s*"douyin-minigames"\)/,
  );
  assert.match(packScript, /\[string\[\]\]\$Exclude\s*=\s*@\(\)/);
  assert.match(packScript, /\[switch\]\$SkipRepoBaseline/);
  assert.match(packScript, /\[switch\]\$IncludeExcluded/);
  const includeGuard = packScript.indexOf("if ($IncludeExcluded)");
  const includeThrow = packScript.indexOf('throw "-IncludeExcluded');
  assert.ok(includeGuard > 0 && includeThrow > includeGuard, "-IncludeExcluded 必须在写盘前 throw");

  // 安全护栏：磁盘根、node_modules/.git/data 路径段、E:\Maltese2 一律拒绝。
  assert.ok(packScript.includes('$seg -in @("node_modules", ".git", "data")'));
  assert.ok(packScript.includes('E:\\Maltese2'));
  assert.ok(packScript.includes('preset-baseline.json'));
  // 负向字面量同时作为契约锚点：绝不产出 sticker-pack.zip / billiards.zip / hello-world.zip。
  for (const legacyZip of ["sticker-pack.zip", "billiards.zip", "hello-world.zip", "relationship.zip"]) {
    assert.ok(packScript.includes(legacyZip), `清理旧 zip 清单应覆盖 ${legacyZip}`);
  }
});

test("release.mjs 在压缩便携包之前生成 resources/plugins 预置目录，Release 资产不含插件 zip", () => {
  assert.ok(releaseScript.includes("RELEASE_EXCLUDED_PLUGINS"));
  assert.ok(releaseScript.includes("RELEASE_RETIRED_PLUGINS"));
  const presetIndex = releaseScript.indexOf("const portablePresetDir =");
  const packIndex = releaseScript.indexOf('scripts/pack-plugins.ps1');
  const zipIndex = releaseScript.indexOf("createZip(portableStage, portableZip)");
  assert.ok(presetIndex > 0 && packIndex > presetIndex && zipIndex > packIndex);
  assert.match(releaseScript, /portablePresetDir,\s*\n\s*"-SkipRepoBaseline"/);
  assert.match(releaseScript, /preset-baseline\.json/);
  assert.ok(releaseScript.includes("must not ship with ${tag} (Item #138)"));
  // Release assets 只推入便携 exe、便携整包 zip 与校验和，不推入任何插件 zip。
  const assetPushes = releaseScript.match(/assets\.push\([^)]*\)/g) ?? [];
  assert.ok(assetPushes.length >= 3);
  for (const push of assetPushes) {
    assert.ok(!/plugin/i.test(push), `Release 资产不得包含插件 zip：${push}`);
  }
});

test("发版文档写清插件范围边界（Item #138 与预置分发）", () => {
  for (const doc of ["docs/local-build-deploy-sop.md", "docs/release-checklist.md", "docs/plugins.md"]) {
    const text = read(...doc.split("/"));
    assert.match(text, /billiards/, `${doc} 未提及 billiards 排除`);
    assert.match(text, /hello-world/, `${doc} 未提及 hello-world 排除`);
  }
  assert.match(read("docs", "release-checklist.md"), /Item #138/);
  assert.ok(read("docs", "plugins.md").includes("sticker-pack.zip"));
});

test(
  "pack-plugins.ps1 实跑：输出 6 个预置目录与基线、清理旧 zip、拒绝排除破坏与安全护栏",
  { skip: process.platform !== "win32" ? "PowerShell 只在 Windows 上可跑" : false },
  () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "maltese-t71-preset-scope-"));
    const runPack = (target, extra = []) =>
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "pack-plugins.ps1"), "-OutputDir", target, ...extra],
        { cwd: root, encoding: "utf8", timeout: 120_000 },
      );

    try {
      const repoBaselinePath = join(root, "examples", "preset-baseline", "preset-baseline.json");
      const repoBaselineBefore = readFileSync(repoBaselinePath);

      const out = join(tmpRoot, "out");
      // 预放旧版 zip、退役/排除目录，确认脚本只清理已知残留且不产生任何 zip。
      mkdirSync(join(out, "relationship"), { recursive: true });
      writeFileSync(join(out, "relationship", "stale.txt"), "stale");
      mkdirSync(join(out, "billiards"), { recursive: true });
      for (const legacyZip of ["sticker-pack.zip", "billiards.zip", "hello-world.zip", "relationship.zip"]) {
        writeFileSync(join(out, legacyZip), "PK fake");
      }

      const scoped = runPack(out);
      assert.equal(scoped.status, 0, `${scoped.stdout}\n${scoped.stderr}`);

      const entries = readdirSync(out).sort();
      assert.deepEqual(entries, [...EXPECTED_PRESET_IDS, "preset-baseline.json"].sort());
      for (const name of entries) {
        if (name === "preset-baseline.json") {
          assert.ok(statSync(join(out, name)).isFile());
        } else {
          assert.ok(statSync(join(out, name)).isDirectory());
          assert.ok(existsSync(join(out, name, "plugin.json")));
        }
      }
      for (const forbidden of [
        "billiards",
        "hello-world",
        "relationship",
        "billiards.zip",
        "hello-world.zip",
        "sticker-pack.zip",
        "relationship.zip",
      ]) {
        assert.ok(!existsSync(join(out, forbidden)), `预置输出不得包含 ${forbidden}`);
      }

      const baseline = JSON.parse(readFileSync(join(out, "preset-baseline.json"), "utf8"));
      assert.equal(baseline.version, 1);
      assert.deepEqual(Object.keys(baseline.plugins).sort(), EXPECTED_PRESET_IDS);
      for (const id of EXPECTED_PRESET_IDS) {
        assert.match(baseline.plugins[id].manifestSha256, /^[0-9a-f]{64}$/);
        assert.match(baseline.plugins[id].treeSha256, /^[0-9a-f]{64}$/);
      }
      // 默认运行时同步仓库基线，源未变时内容字节级不变。
      assert.deepEqual(readFileSync(repoBaselinePath), repoBaselineBefore);

      // -IncludeExcluded：直接非 0 退出且在任何写盘前报错。
      const includeAllDir = join(tmpRoot, "include-all");
      const includeAll = runPack(includeAllDir, ["-IncludeExcluded"]);
      assert.notEqual(includeAll.status, 0, "-IncludeExcluded 必须非 0 退出");
      assert.ok(!existsSync(includeAllDir), "-IncludeExcluded 失败时不得创建输出目录");

      // -Exclude sticker-pack -SkipRepoBaseline：少一个预置，且绝不污染仓库基线。
      const excludeOut = join(tmpRoot, "exclude-out");
      const excludeRun = runPack(excludeOut, ["-Exclude", "sticker-pack", "-SkipRepoBaseline"]);
      assert.equal(excludeRun.status, 0, `${excludeRun.stdout}\n${excludeRun.stderr}`);
      assert.ok(!existsSync(join(excludeOut, "sticker-pack")));
      const excludeBaseline = JSON.parse(readFileSync(join(excludeOut, "preset-baseline.json"), "utf8"));
      assert.deepEqual(
        Object.keys(excludeBaseline.plugins).sort(),
        EXPECTED_PRESET_IDS.filter((id) => id !== "sticker-pack"),
      );
      assert.deepEqual(readFileSync(repoBaselinePath), repoBaselineBefore);

      // 安全护栏：路径段含 data 或 node_modules 时拒绝写入。
      const dataOut = join(tmpRoot, "data", "plugins");
      const dataGuard = runPack(dataOut, ["-SkipRepoBaseline"]);
      assert.notEqual(dataGuard.status, 0, "data 路径段必须被安全护栏拒绝");
      assert.ok(!existsSync(join(dataOut, "preset-baseline.json")));

      const nmOut = join(tmpRoot, "node_modules", "plugins");
      const nmGuard = runPack(nmOut, ["-SkipRepoBaseline"]);
      assert.notEqual(nmGuard.status, 0, "node_modules 路径段必须被安全护栏拒绝");
      assert.ok(!existsSync(join(nmOut, "preset-baseline.json")));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);
