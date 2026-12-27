// T-71 hotfix：官方预置插件随包分发、预置基线哈希一致性与前端 Preset 契约回归测试。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  getPluginIntegrityBlockedMessage,
  isPluginIntegrityBlocked,
  isPresetPluginEntry,
  PLUGIN_INTEGRITY_BLOCKED_MESSAGE,
  PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE,
} from "../src/pluginIntegrity.ts";
import {
  HOST_PINNED_PLUGIN_LABELS,
  buildHostPinnedPageDescriptor,
  resolvePinnedPage,
  resolvePinnedPageForWindow,
} from "../src/pinnedPageRegistry.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...segments) => readFileSync(join(root, ...segments), "utf8");
const readJson = (...segments) => JSON.parse(read(...segments));

const PRESET_IDS = ["video-automation", "relation", "orca-monitor", "douyin-open-cli", "sticker-pack", "douyin-minigames"];

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 与 src-tauri/src/plugin_package.rs 的 compute_tree_sha256 逐字节一致：
// 相对路径使用 '/'，跳过任一路径段以 ".maltese-" 开头的文件，
// 按 UTF-8 字节序（Rust Ord / StringComparer.Ordinal）排序，
// 每项拼接 "<rel>\0<decimal byte length>\0<sha256hex>" 后整体 SHA-256。
function computeTreeSha256(pluginDir) {
  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      const stat = lstatSync(full);
      assert.equal(stat.isSymbolicLink(), false, `预置目录不允许符号链接：${full}`);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        const rel = full.slice(pluginDir.length + 1).replace(/\\/g, "/");
        if (!rel.split("/").some((seg) => seg.startsWith(".maltese-"))) {
          files.push({ rel, full });
        }
      }
    }
  };
  walk(pluginDir);
  files.sort((a, b) => Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")));
  const chunks = [];
  for (const { rel, full } of files) {
    const bytes = readFileSync(full);
    chunks.push(Buffer.from(`${rel}\0`, "utf8"));
    chunks.push(Buffer.from(`${bytes.length}\0`, "utf8"));
    chunks.push(Buffer.from(sha256Hex(bytes), "ascii"));
  }
  return sha256Hex(Buffer.concat(chunks));
}

test("tauri.conf.json bundle.resources 映射 6 个预置与预置基线且保留宠物素材，版本仍为 2.1.2", () => {
  const tauriConf = readJson("src-tauri", "tauri.conf.json");
  assert.equal(tauriConf.version, "2.1.2");
  assert.equal(readJson("package.json").version, "2.1.2");
  assert.match(read("src-tauri", "Cargo.toml"), /^version = "2\.1\.2"/m);

  const resources = tauriConf.bundle.resources;
  assert.equal(typeof resources, "object");
  assert.equal(resources["../assets/pets"], "assets/pets");
  assert.ok(existsSync(join(root, "assets", "pets")), "宠物素材源目录必须存在");

  const normalizedEntries = new Map(
    Object.entries(resources).map(([source, target]) => [
      source.replace(/\\/g, "/").replace(/\/+$/, ""),
      String(target).replace(/\\/g, "/").replace(/\/+$/, ""),
    ]),
  );
  assert.equal(normalizedEntries.get("../examples/preset-baseline"), "plugins");
  for (const id of PRESET_IDS) {
    assert.equal(normalizedEntries.get(`../examples/plugins/${id}`), `plugins/${id}`);
    assert.ok(existsSync(join(root, "examples", "plugins", id, "plugin.json")));
  }

  // 映射整个目录时，源目录内只能有 preset-baseline.json，避免额外文件污染预置根。
  assert.deepEqual(readdirSync(join(root, "examples", "preset-baseline")), ["preset-baseline.json"]);
});

test("仓库 preset-baseline.json 与 6 个预置目录的 manifestSha256 / treeSha256 完全一致", () => {
  const gitAttributes = read(".gitattributes");
  assert.ok(gitAttributes.includes("examples/plugins/** text=auto eol=lf"));
  assert.ok(gitAttributes.includes("examples/plugins/**/*.gif binary -eol"));
  assert.ok(gitAttributes.includes("examples/preset-baseline/*.json text eol=lf"));

  const baselineRaw = read("examples", "preset-baseline", "preset-baseline.json");
  assert.equal(baselineRaw.includes("\r"), false, "基线 JSON 必须为 LF，避免换行影响打包一致性");
  const baseline = JSON.parse(baselineRaw);
  assert.equal(baseline.version, 1);
  assert.deepEqual(Object.keys(baseline.plugins).sort(), [...PRESET_IDS].sort());

  for (const id of PRESET_IDS) {
    const dir = join(root, "examples", "plugins", id);
    const manifestBytes = readFileSync(join(dir, "plugin.json"));
    assert.equal(Buffer.from(manifestBytes).includes(Buffer.from("\r")), false, `${id}/plugin.json 必须 LF 行尾`);
    const entry = baseline.plugins[id];
    assert.equal(entry.manifestSha256, sha256Hex(manifestBytes), `${id} manifestSha256 不匹配`);
    assert.equal(entry.treeSha256, computeTreeSha256(dir), `${id} treeSha256 不匹配`);
  }
});

test("6 个预置 manifest 符合 v2 Preset 契约，sticker-pack 为纯数据包且排除/退役项不入预置基线", () => {
  const baseline = readJson("examples", "preset-baseline", "preset-baseline.json");
  for (const excluded of ["billiards", "hello-world", "relationship"]) {
    assert.equal(baseline.plugins[excluded], undefined);
  }
  for (const id of PRESET_IDS) {
    const manifest = readJson("examples", "plugins", id, "plugin.json");
    assert.equal(manifest.schemaVersion, 2, `${id} schemaVersion`);
    assert.equal(manifest.id, id);
    assert.equal(manifest.ui, "host");
    assert.equal(typeof manifest.license, "string");
    assert.ok(manifest.license.trim().length > 0);
    assert.ok(Array.isArray(manifest.capabilities));
    for (const cap of manifest.capabilities) {
      assert.ok(["process", "ui.html", "stickerPack"].includes(cap), `${id} 非法 v2 capability ${cap}`);
    }
    assert.ok(Array.isArray(manifest.actions));
  }
  const sticker = readJson("examples", "plugins", "sticker-pack", "plugin.json");
  assert.deepEqual(sticker.capabilities, ["stickerPack"]);
  assert.deepEqual(sticker.actions, []);
  const pack = readJson("examples", "plugins", "sticker-pack", "sticker-pack.json");
  assert.ok(Array.isArray(pack.entries) && pack.entries.length > 0);
  for (const entry of pack.entries) {
    assert.ok(existsSync(join(root, "examples", "plugins", "sticker-pack", entry.file)));
  }
});

test("前端完整性拦截与固定窗/Tab 解析对 Preset 正确处理：ok 放行、非 ok 用预置专属提示拦截", () => {
  assert.deepEqual(Object.keys(HOST_PINNED_PLUGIN_LABELS).sort(), [...PRESET_IDS].sort());

  for (const id of PRESET_IDS) {
    const descriptor = buildHostPinnedPageDescriptor(id);
    assert.ok(descriptor, `缺少 ${id} 的 host descriptor`);
    assert.equal(descriptor.kind, "host");
    assert.equal(descriptor.embeddable, true);
    assert.equal(descriptor.id, `plugin:${id}`);

    const card = {
      id,
      name: manifestName(id),
      version: "1.0.0",
      builtin: false,
      locked: true,
      trust: "preset",
      integrity: "ok",
      ui: "host",
    };
    assert.equal(isPluginIntegrityBlocked(card), false, `${id} integrity=ok 不应被拦截`);
    assert.equal(isPresetPluginEntry(card), true);
    const resolution = resolvePinnedPage({ pageId: `plugin:${id}`, plugins: [card] });
    assert.equal(resolution.status, "ready", `${id} 固定窗解析应 ready`);
    assert.equal(resolution.descriptor.kind, "host");
    assert.equal(resolution.descriptor.embeddable, true);

    for (const bad of ["modified", "unknown", "missing"]) {
      const tampered = { ...card, integrity: bad };
      assert.equal(isPluginIntegrityBlocked(tampered), true, `${id} integrity=${bad} 必须拦截`);
      assert.equal(isPresetPluginEntry(tampered), true);
      assert.equal(
        getPluginIntegrityBlockedMessage(tampered),
        PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE,
        `${id} integrity=${bad} 必须返回预置专属提示`,
      );
      const pinnedRes = resolvePinnedPage({ pageId: `plugin:${id}`, plugins: [tampered] });
      assert.equal(pinnedRes.status, "runtime-error", `${id} 篡改后固定窗应拦截`);
      assert.ok(
        pinnedRes.message.includes(PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE),
        `${id} 固定窗错误文案必须包含预置专属提示: ${pinnedRes.message}`,
      );
      assert.equal(
        pinnedRes.message.includes("请在插件中心重新安装"),
        false,
        `${id} 固定窗错误文案不得引导去插件中心重装`,
      );
      const windowOutcome = resolvePinnedPageForWindow({ pageId: `plugin:${id}`, plugins: [tampered] });
      assert.equal(windowOutcome.resolution.status, "runtime-error");
      assert.ok(windowOutcome.fallback?.message.includes(PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE));
      assert.equal(windowOutcome.fallback?.message.includes("请在插件中心重新安装"), false);
    }
  }

  // 仅带 trust="preset"（未显式 locked）同样按预置身份返回预置专属提示；本地第三方插件返回重装提示。
  assert.equal(
    getPluginIntegrityBlockedMessage({ builtin: false, trust: "preset", integrity: "modified" }),
    PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE,
  );
  assert.equal(
    getPluginIntegrityBlockedMessage({ builtin: false, trust: "local", locked: false, integrity: "modified" }),
    PLUGIN_INTEGRITY_BLOCKED_MESSAGE,
  );
  const localTamperedRes = resolvePinnedPage({
    pageId: "plugin:third-party",
    plugins: [
      {
        id: "third-party",
        name: "第三方测试",
        builtin: false,
        locked: false,
        trust: "local",
        integrity: "modified",
        ui: "C:\\plugins\\third-party\\index.html",
        path: "C:\\plugins\\third-party",
      },
    ],
  });
  assert.equal(localTamperedRes.status, "runtime-error");
  assert.ok(localTamperedRes.message.includes(PLUGIN_INTEGRITY_BLOCKED_MESSAGE));
  assert.equal(localTamperedRes.message.includes("预置插件"), false);

  // 预置提示引导修复/重装应用，绝不引导用户手装插件 zip 或去插件中心重装。
  assert.ok(PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE.includes("预置"));
  assert.ok(PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE.includes("无需手动安装插件 zip"));
  assert.ok(PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE.includes("重新安装应用"));
  assert.ok(PLUGIN_INTEGRITY_BLOCKED_MESSAGE.length > 0);
});

function manifestName(id) {
  return readJson("examples", "plugins", id, "plugin.json").name;
}

test("前端面板与宿主组件统一收敛到 pluginIntegrity SSOT 且后端 list_plugins 不短路预置降级", () => {
  const panel = read("src", "PluginsPanel.tsx");
  assert.ok(panel.includes("const canToggle = !plugin.builtin;"));
  assert.ok(panel.includes("const canRemove = !plugin.builtin && !plugin.locked;"));
  assert.ok(panel.includes("if (plugin.builtin || plugin.locked) return;"));
  assert.ok(panel.includes("t.plugins.presetIntegrityBlockedHint"));
  assert.ok(panel.includes("isPluginIntegrityBlocked(plugin)"));
  assert.ok(panel.includes("isPresetPluginEntry(plugin)"));

  const pinnedHost = read("src", "PinnedPluginHost.tsx");
  assert.ok(pinnedHost.includes("getPluginIntegrityBlockedMessage"));
  const pinnedRegistry = read("src", "pinnedPageRegistry.ts");
  assert.ok(pinnedRegistry.includes("getPluginIntegrityBlockedMessage"));
  const tabPage = read("src", "PluginTabPage.tsx");
  assert.ok(tabPage.includes("isPluginIntegrityBlocked"));
  assert.ok(tabPage.includes("getPluginIntegrityBlockedMessage"));
  assert.ok(tabPage.indexOf("if (integrityBlocked)") < tabPage.indexOf("renderHostPlugin(pluginId"));
  const pluginWindow = read("src", "plugins", "PluginWindow.tsx");
  assert.ok(pluginWindow.includes("isPluginIntegrityBlocked"));
  assert.ok(pluginWindow.includes("isPresetPluginEntry"));
  assert.ok(pluginWindow.includes("getPluginIntegrityBlockedMessage"));

  // Rust IPC list_plugins 直接委托 list_plugins_in_roots，不得提前 read_installed_state 短路预置降级。
  const rustPlugins = read("src-tauri", "src", "plugins.rs");
  const listFnMatch = rustPlugins.match(/pub fn list_plugins\([^)]*\)\s*->\s*Result<PluginList,\s*String>\s*\{[\s\S]*?\n\}/);
  assert.ok(listFnMatch, "未找到 list_plugins 命令定义");
  assert.equal(listFnMatch[0].includes("read_installed_state"), false, "list_plugins 不得提前 read_installed_state 短路");
  assert.ok(listFnMatch[0].includes("list_plugins_in_roots(&roots)"));

  const registry = read("src", "plugins", "pluginHostRegistry.tsx");
  assert.ok(registry.includes('"sticker-pack":'), "pluginHostRegistry 必须注册 sticker-pack 宿主界面");

  // 语言包 zh-CN / en 同步新增预置提示键。
  assert.ok(read("src", "i18n", "locales", "zh-CN.ts").includes("presetIntegrityBlockedHint:"));
  assert.ok(read("src", "i18n", "locales", "en.ts").includes("presetIntegrityBlockedHint:"));
  assert.ok(read("src", "i18n", "types.ts").includes("presetIntegrityBlockedHint: string;"));
});
