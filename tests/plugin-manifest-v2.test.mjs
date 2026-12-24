import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const rustPackage = read("src-tauri/src/plugin_package.rs");
const rustStore = read("src-tauri/src/plugin_store.rs");
const rustPlugins = read("src-tauri/src/plugins.rs");
const rustLib = read("src-tauri/src/lib.rs");
const tsErrors = read("src/plugins/pluginErrors.ts");
const zhLocale = read("src/i18n/locales/zh-CN.ts");
const enLocale = read("src/i18n/locales/en.ts");
const docs = read("docs/plugins.md");
const panel = read("src/PluginsPanel.tsx");
const dialog = read("src/plugins/PluginInstallDialog.tsx");
const sandbox = read("src/plugins/pluginSandbox.ts");
const pluginWindow = read("src/plugins/PluginWindow.tsx");
const tabPage = read("src/PluginTabPage.tsx");
const pinnedHost = read("src/PinnedPluginHost.tsx");
const pinnedRegistry = read("src/pinnedPageRegistry.ts");
const pluginIntegrity = read("src/pluginIntegrity.ts");
const tabPreferences = read("src/tabPreferences.ts");

function extractRustErrorCodes(source) {
  const block = /pub const ERROR_CODES: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  return [...block.matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]);
}

function extractTsErrorCodes(source) {
  const block = /export const PLUGIN_ERROR_CODES = \[([\s\S]*?)\] as const;/.exec(source)?.[1] ?? "";
  return [...block.matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]);
}

function extractLocaleErrorKeys(source) {
  const pluginsStart = source.indexOf("  plugins: {");
  assert.ok(pluginsStart >= 0, "locale must define a plugins block");
  const pluginsEnd = source.indexOf("\n  },", pluginsStart);
  assert.ok(pluginsEnd > pluginsStart, "locale plugins block must close");
  const pluginsBlock = source.slice(pluginsStart, pluginsEnd);
  const start = pluginsBlock.indexOf("    errors: {");
  assert.ok(start >= 0, "locale must define plugins.errors");
  const block = pluginsBlock.slice(start + "    errors: {".length);
  const end = block.indexOf("\n    },");
  assert.ok(end >= 0, "locale errors block must close");
  return [...block.slice(0, end).matchAll(/^\s{6}([a-z0-9_]+):/gm)].map((match) => match[1]);
}

test("frozen plugin error codes stay identical across Rust, TypeScript and both locales", () => {
  const rustCodes = extractRustErrorCodes(rustPackage);
  const tsCodes = extractTsErrorCodes(tsErrors);
  assert.ok(rustCodes.length >= 30, `expected full error table, got ${rustCodes.length}`);
  assert.deepEqual(tsCodes, rustCodes, "pluginErrors.ts must mirror Rust ERROR_CODES in order");
  assert.equal(new Set(rustCodes).size, rustCodes.length, "error codes must be unique");
  const zhKeys = extractLocaleErrorKeys(zhLocale);
  const enKeys = extractLocaleErrorKeys(enLocale);
  assert.deepEqual(zhKeys, rustCodes, "zh-CN plugins.errors must cover every frozen code in order");
  assert.deepEqual(enKeys, rustCodes, "en plugins.errors must cover every frozen code in order");
  for (const code of rustCodes) {
    assert.match(tsErrors, new RegExp(`"${code}"`));
    assert.match(docs, new RegExp("`" + code + "`"), `docs/plugins.md must document ${code}`);
  }
});

test("manifest v2 contract is documented with strict validation boundaries", () => {
  assert.match(docs, /manifest v2/);
  assert.match(docs, /"schemaVersion": 2/);
  assert.match(docs, /reserved_plugin_id/);
  assert.match(docs, /host_ui_reserved/);
  assert.match(docs, /unsupported_capability/);
  assert.match(docs, /storage\.local/);
  assert.match(docs, /clipboard\.read/);
  assert.match(docs, /pet\.bubble/);
  assert.match(docs, /powershell\.exe/);
  assert.match(docs, /pwsh\.exe/);
  assert.match(docs, /python\.exe/);
  assert.match(docs, /node\.exe/);
  assert.match(docs, /\.exe` \/ `\.com` \/ `\.bat` \/ `\.cmd`/);
  assert.match(rustPackage, /pub const ALLOWED_CAPABILITIES: &\[&str\] = &\["process", "ui\.html", "stickerPack"\];/);
  assert.match(rustPackage, /"storage\.local"/);
  assert.match(rustPackage, /"maltese\."/);
  assert.match(rustPackage, /pub fn validate_action_command/);
  assert.match(rustPackage, /v2 插件动作命令不能使用 \$\{pluginDir\} 占位符/);
  assert.match(docs, /保留名 `video-automation`、`relation`、`relationship`、`orca-monitor`、`douyin-open-cli`、`billiards`、`sticker-pack`/);
});

test("package safety limits and lifecycle transaction design are documented and wired", () => {
  for (const token of [
    "package_too_large",
    "package_too_many_files",
    "package_unsafe_path",
    "package_unsupported_entry",
    "package_layout_invalid",
    "lifecycle.json",
    ".staging",
    ".backup",
    "installed.json",
    "plugin-data",
    "reconcile_plugin_state",
  ]) {
    assert.ok(docs.includes(token), `docs/plugins.md must mention ${token}`);
    assert.ok(
      `${rustPackage}\n${rustStore}\n${rustPlugins}\n${rustLib}`.includes(token),
      `Rust sources must retain ${token}`,
    );
  }
  assert.match(rustPackage, /pub const MAX_ENTRIES: usize = 1000;/);
  assert.match(docs, /`packageSha256`/);
  assert.match(docs, /`treeSha256`/);
  assert.ok(rustStore.includes("package_sha256"));
  assert.ok(rustStore.includes("tree_sha256"));
  assert.match(docs, /allowDowngrade/);
  assert.match(docs, /acceptPermissionChanges/);
  assert.ok(rustStore.includes("allow_downgrade"));
  assert.ok(rustStore.includes("accept_permission_changes"));
  assert.match(rustPackage, /pub const MAX_TOTAL_UNCOMPRESSED: u64 = 100 \* 1024 \* 1024;/);
  assert.match(rustPackage, /pub const MAX_SINGLE_FILE: u64 = 50 \* 1024 \* 1024;/);
  assert.match(rustPackage, /pub const MAX_COMPRESSION_RATIO: u64 = 100;/);
  assert.match(rustPackage, /pub fn compute_tree_sha256/);
  assert.match(rustPackage, /\.maltese-/);
  assert.match(rustStore, /static LIFECYCLE_LOCK: Mutex<\(\)>/);
  assert.match(rustStore, /AUDIT_MAX_FILE_BYTES: u64 = 5 \* 1024 \* 1024/);
  assert.match(rustStore, /AUDIT_RETENTION_DAYS: i64 = 30/);
  assert.match(rustStore, /AUDIT_MAX_FILES: usize = 60/);
});

test("capability confirmation UX and install/upgrade flow use preview and consent options", () => {
  assert.match(panel, /invoke<PluginPackagePreview>\("preview_plugin_package", \{ source \}\)/);
  assert.match(panel, /<PluginInstallDialog/);
  assert.match(panel, /invoke<PluginInfo>\("upgrade_plugin"/);
  assert.match(panel, /acceptPermissionChanges: preview\.requiresConsent \? consentChecked : false/);
  assert.match(panel, /allowDowngrade: preview\.nextAction === "downgrade" && allowDowngradeChecked/);
  assert.match(panel, /repair: preview\.nextAction === "repair"/);
  assert.match(panel, /invoke<number>\("plugin_data_size", \{ id: plugin\.id \}\)/);
  assert.match(panel, /invoke\("remove_plugin", \{ id: plugin\.id, deleteData \}\)/);
  assert.match(panel, /removeDataLabel/);
  assert.match(panel, /describePluginError\(t, error\)/);
  assert.match(dialog, /preview\.permissionDiff/);
  assert.match(dialog, /diff\.addedCapabilities/);
  assert.match(dialog, /diff\.actionsAdded/);
  assert.match(dialog, /diff\.actionsChanged/);
  assert.match(dialog, /consentNewPermissions/);
  assert.match(dialog, /consentDowngrade/);
  assert.match(dialog, /safeHomepage/);
  assert.ok(dialog.includes("https?:\\/\\/"), "homepage must be restricted to http(s)");
  assert.match(panel, /integrityBlocked/);
  assert.match(panel, /plugin-card__badge--danger/);
});

test("shared iframe sandbox and CSP isolate all plugin pages and reload on upgrade", () => {
  assert.match(sandbox, /export const PLUGIN_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups"/);
  assert.match(sandbox, /export const PLUGIN_IFRAME_CSP/);
  assert.match(sandbox, /default-src 'none'/);
  assert.match(sandbox, /connect-src 'none'/);
  assert.match(sandbox, /frame-src 'none'/);
  assert.match(sandbox, /object-src 'none'/);
  assert.match(sandbox, /base-uri 'none'/);
  assert.match(sandbox, /form-action 'none'/);
  assert.match(sandbox, /worker-src 'none'/);
  for (const source of [pluginWindow, tabPage, pinnedHost]) {
    assert.match(source, /PLUGIN_IFRAME_SANDBOX/);
    assert.match(source, /PLUGIN_IFRAME_CSP/);
    assert.equal(/sandbox="[^"]*allow-same-origin/.test(source), false);
  }
  assert.match(
    pinnedRegistry,
    /export const PINNED_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups"/,
  );
  assert.match(pluginWindow, /payload\.state === "upgraded"/);
  assert.match(pluginWindow, /setReloadNonce/);
  assert.match(pluginWindow, /integrityBlocked/);
  assert.match(tsErrors, /export function parsePluginErrorCode/);
  assert.match(tsErrors, /export function describePluginError/);
  assert.match(tsErrors, /t\.plugins\.errors/);
});

test("audit event model is metadata-only, rotated and documented", () => {
  assert.match(docs, /action\.run/);
  assert.match(docs, /action\.deny/);
  assert.match(docs, /tamper/);
  assert.match(docs, /recovery/);
  assert.match(docs, /argsHash/);
  assert.match(docs, /plugin-audit/);
  assert.match(docs, /不记录参数原文/);
  assert.match(rustStore, /pub struct PluginAuditEvent/);
  assert.match(rustStore, /args_hash: Option<String>/);
  assert.match(rustStore, /pub fn args_digest/);
  assert.equal(rustStore.includes("pub args: Vec<String>"), false);
  assert.match(rustStore, /audit-\{day\}-\{index\}\.jsonl/);
});

test("official v1 plugins keep compatibility while S8–S10 stay explicitly out of scope", () => {
  assert.match(docs, /兼容矩阵/);
  for (const id of ["video-automation", "relation", "relationship", "orca-monitor", "douyin-open-cli", "billiards", "sticker-pack"]) {
    assert.ok(docs.includes(id), `compat matrix missing ${id}`);
    assert.ok(rustPackage.includes(`"${id}"`), `reserved ids missing ${id}`);
  }
  assert.match(docs, /未实现边界（S8–S10/);
  assert.match(docs, /S8 签名信任/);
  assert.match(docs, /S9 宿主 API 桥/);
  assert.match(docs, /S10 OS 级进程沙箱/);
  assert.match(rustPlugins, /pub fn run_plugin_action_in_roots/);
  assert.match(rustPlugins, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
  assert.match(rustPlugins, /MALTESE_PLUGIN_DATA_DIR/);
  assert.match(rustPlugins, /action_already_running/);
  assert.match(rustPlugins, /action_spawn_failed/);
  // hotfix 在 2.1.1 上原地修复，不升版本号。
  assert.match(read("package.json"), /"version": "2\.1\.1"/);
  assert.match(read("src-tauri/tauri.conf.json"), /"version": "2\.1\.1"/);
  assert.match(read("src-tauri/Cargo.toml"), /^version = "2\.1\.1"/m);
});

test("2.1.1 P1 fixes keep source guard first, frozen preflight codes, and integrity blockers", () => {
  const previewStart = rustPlugins.indexOf("pub fn preview_plugin_package");
  const installStart = rustPlugins.indexOf("pub fn install_plugin");
  const upgradeStart = rustPlugins.indexOf("pub fn upgrade_plugin");
  const removeStart = rustPlugins.indexOf("pub fn remove_plugin");
  assert.ok(previewStart > 0 && installStart > previewStart && upgradeStart > installStart && removeStart > upgradeStart);
  const previewBlock = rustPlugins.slice(previewStart, installStart);
  const installBlock = rustPlugins.slice(installStart, upgradeStart);
  const upgradeBlock = rustPlugins.slice(upgradeStart, removeStart);
  const app = read("src/App.tsx");

  assert.ok(previewBlock.includes("guard_plugin_source(&source)?"));
  assert.ok(previewBlock.indexOf("guard_plugin_source") < previewBlock.indexOf("PathBuf::from"));
  assert.ok(previewBlock.indexOf("guard_plugin_source") < previewBlock.indexOf("zip_preflight"));
  for (const [label, block] of [["install", installBlock], ["upgrade", upgradeBlock]]) {
    assert.ok(block.includes("prepare_plugin_source_for_command"), `${label} must guard source first`);
    assert.ok(block.indexOf("prepare_plugin_source_for_command") < block.indexOf("PathBuf::from"), label);
    assert.ok(block.indexOf("prepare_plugin_source_for_command") < block.indexOf("zip_preflight"), label);
    assert.ok(block.includes("zip_preflight(&source)?;"), `${label} keeps zip_preflight(&source)?;`);
    assert.ok(block.includes("audit_command_denied"), `${label} must audit preflight denial`);
  }
  assert.ok(installBlock.includes('audit_command_denied(&roots, "install", &error)'));
  assert.ok(upgradeBlock.includes('audit_command_denied(&roots, "upgrade", &error)'));
  assert.match(rustStore, /pub fn validate_plugin_source_text/);
  assert.match(rustStore, /trimmed\.starts_with\("\/\/"\)/);
  for (const code of [
    "package_too_large",
    "package_too_many_files",
    "package_unsafe_path",
    "package_layout_invalid",
    "package_unsupported_entry",
    "source_invalid",
  ]) {
    assert.ok(rustPlugins.includes(`[${code}]`), `zip_preflight must prefix ${code}`);
  }

  // P1-3：标签页/固定窗解析跳过非 ok 完整性，渲染组件自身也拦截并显示安全提示。
  assert.match(pluginIntegrity, /!plugin\.builtin/);
  assert.match(pluginIntegrity, /plugin\.integrity !== "ok"/);
  assert.ok(tabPreferences.includes("isPluginIntegrityBlocked"));
  assert.ok(pinnedRegistry.includes("isPluginIntegrityBlocked"));
  assert.match(tabPage, /const integrityBlocked =/);
  assert.match(tabPage, /PLUGIN_INTEGRITY_BLOCKED_MESSAGE/);
  assert.ok(tabPage.indexOf("if (integrityBlocked)") < tabPage.indexOf("renderHostPlugin(pluginId"));
  assert.ok(tabPage.indexOf("if (integrityBlocked)") < tabPage.indexOf("convertFileSrc(pluginUi)"));
  assert.match(pinnedHost, /isPluginIntegrityBlocked\(resolution\.plugin\)/);
  assert.match(pinnedHost, /PLUGIN_INTEGRITY_BLOCKED_MESSAGE/);
  assert.ok(
    pinnedHost.indexOf("isPluginIntegrityBlocked(resolution.plugin)") < pinnedHost.indexOf('descriptor.kind === "iframe"'),
    "PinnedPluginHost must block before rendering host or iframe",
  );
  assert.match(app, /pluginIntegrity=\{pluginCatalog\.plugins\.find/);

  // P1-5：stickerPack 是 v2 允许能力但必须保持数据型互斥。
  assert.match(rustPackage, /"stickerPack"/);
  assert.match(rustPackage, /表情包插件只允许数据（stickerPack），不能声明 actions 或 process 能力/);
});