// Builds, signs and publishes a release that in-app updates can pick up.
//
// Usage:
//   pnpm release [--base-url <url>] [--dry-run] [--output-dir <dir>] [--no-upload]
//
// Explicit CI environment (otherwise the Windows local signing config is used):
//   TAURI_SIGNING_PRIVATE_KEY           private key content (or its path)
//   TAURI_SIGNING_PRIVATE_KEY_PASSWORD  empty string when the key has no password
//   TAURI_UPDATER_PUBKEY                public key content, must match the private key
//
// The script refuses to run when the three version fields disagree, when the
// release notes file is missing, or (with uploads) when the working tree has
// uncommitted changes. Published versions are never overwritten.
//
// The signed build is a hard gate: the overlay written by
// prepare-release-config.mjs must carry the real public key and
// `createUpdaterArtifacts`, the build must produce a `.sig`, the shipped exe
// must embed the public key, and latest.json must match the `.sig` byte for
// byte. Any failure stops the release instead of publishing a broken updater.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { loadSigningEnvironment } from "./release-signing.mjs";
import {
  readAppVersion,
  readOverlay,
  resolveReleaseLayout,
  RELEASE_EXCLUDED_PLUGINS,
  RELEASE_RETIRED_PLUGINS,
} from "./release-layout.mjs";
import { decodePublicKey, DEFAULT_EXPECTED_FINGERPRINT } from "./verify-updater-signature.mjs";

const REPO = "maolouis/Maltese";
const layout = resolveReleaseLayout();

const args = process.argv.slice(2);
const baseFlag = args.indexOf("--base-url");
const outputFlag = args.indexOf("--output-dir");
const baseUrl = baseFlag >= 0 ? args[baseFlag + 1] : "";
if (outputFlag >= 0 && (!args[outputFlag + 1] || args[outputFlag + 1].startsWith("--"))) {
  console.error("\n✗ --output-dir needs a directory path.");
  process.exit(1);
}
const outputDir = outputFlag >= 0 ? resolve(args[outputFlag + 1]) : "";
const dryRun = args.includes("--dry-run");
const upload = !dryRun && !args.includes("--no-upload");

if (baseFlag >= 0 && (!baseUrl || !URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:")) {
  fail("--base-url requires a valid HTTPS URL.");
}

// The private key and its password stay in this process and reach exactly one
// child: the signed `tauri build`. Every other child (git, gh, node helpers,
// PowerShell, Defender) gets `safeEnv`, which only carries the public key.
let signingEnv;
try {
  signingEnv = loadSigningEnvironment();
} catch (error) {
  fail(error.message);
}
const SECRET_ENV_KEYS = ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"];
const safeEnv = { ...process.env };
for (const key of SECRET_ENV_KEYS) delete safeEnv[key];
safeEnv.TAURI_UPDATER_PUBKEY = signingEnv.TAURI_UPDATER_PUBKEY;

function fail(message) {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

function step(title) {
  console.log(`\n== ${title}`);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
    // Only the `pnpm` shim is a `.cmd` on Windows and needs cmd.exe. Everything
    // else is a real executable: shell:false keeps `&`/spaces in paths intact.
    shell: options.shell === true,
    env: options.env ?? safeEnv,
    windowsHide: true,
  });
  if (result.error) fail(`${command} failed: ${result.error.message}`);
  if (!options.allowFailure && result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  return result;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Zip a staging directory so the archive root holds the exe and `resources/`,
// matching the portable layout users unzip over their install directory.
function createZip(stagePath, zipPath) {
  rmSync(zipPath, { force: true });
  const result = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
        "[IO.Compression.ZipFile]::CreateFromDirectory($env:MALTESE_ZIP_SOURCE, $env:MALTESE_ZIP_TARGET, " +
        "[IO.Compression.CompressionLevel]::Optimal, $false)",
    ],
    {
      stdio: "inherit",
      env: { ...safeEnv, MALTESE_ZIP_SOURCE: stagePath, MALTESE_ZIP_TARGET: zipPath },
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0) fail(`Could not create ${zipPath}.`);
}

const version = readAppVersion(layout);
const pkgVersion = JSON.parse(readFileSync(join(layout.root, "package.json"), "utf8")).version;
const cargoVersion = readFileSync(join(layout.root, "src-tauri", "Cargo.toml"), "utf8").match(/^version\s*=\s*"([^"]+)"/m)?.[1];

if (!cargoVersion) fail(`Could not read the version from src-tauri/Cargo.toml.`);
if (pkgVersion !== version || cargoVersion !== version) {
  fail(
    `Version mismatch: package.json=${pkgVersion}, Cargo.toml=${cargoVersion}, tauri.conf.json=${version}.\n` +
      "Bump all three to the same value before releasing.",
  );
}

const tag = `v${version}`;
const notesFile = join(layout.releaseNotesDir, `${tag}.md`);
if (!existsSync(notesFile)) fail(`Missing release notes: ${notesFile}`);

if (!signingEnv.TAURI_UPDATER_PUBKEY?.trim()) {
  fail("TAURI_UPDATER_PUBKEY is not set; the built app would reject every update.");
}
if (!signingEnv.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
  fail("TAURI_SIGNING_PRIVATE_KEY is not set; cannot sign the updater artifacts.");
}
if (signingEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
  fail(
    "TAURI_SIGNING_PRIVATE_KEY_PASSWORD is not set. Use an empty string for keys without a password,\n" +
      'otherwise the build waits for interactive input: $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""',
  );
}

let publicKey;
try {
  publicKey = decodePublicKey(signingEnv.TAURI_UPDATER_PUBKEY, "TAURI_UPDATER_PUBKEY");
} catch (error) {
  fail(error.message);
}
if (publicKey.fingerprint !== DEFAULT_EXPECTED_FINGERPRINT) {
  fail(
    `TAURI_UPDATER_PUBKEY fingerprint is ${publicKey.fingerprint}, expected ${DEFAULT_EXPECTED_FINGERPRINT}.\n` +
      "This branch must keep the current key chain; rotating the key breaks every installed client.",
  );
}
console.log(`Signing key: ${publicKey.fingerprint}`);

if (upload) {
  const dirty = run("git", ["status", "--porcelain"], { capture: true }).stdout;
  if (dirty.trim()) fail(`Working tree has uncommitted changes:\n${dirty}`);
  const auth = run("gh", ["auth", "status"], { capture: true, allowFailure: true });
  if (auth.status !== 0) fail("gh is not authenticated. Run `gh auth login` first.");
  const existing = run("gh", ["release", "view", tag, "--repo", REPO], { capture: true, allowFailure: true });
  if (existing.status === 0) fail(`Release ${tag} already exists. Bump the version instead of replacing published update packages.`);
}

step("1/7 Release overlay");
run("node", ["scripts/prepare-release-config.mjs"]);
run("node", ["scripts/prepare-release-config.mjs", "--check"]);
const overlay = readOverlay(layout);
if ((overlay.plugins?.updater?.pubkey ?? "").trim() !== publicKey.pubkeyText) {
  fail("src-tauri/tauri.release.conf.json does not carry the resolved public key.");
}
if (overlay.bundle?.createUpdaterArtifacts !== true) {
  fail("src-tauri/tauri.release.conf.json does not enable bundle.createUpdaterArtifacts; no .sig would be produced.");
}
if (overlay.plugins?.updater?.dangerousInsecureTransportProtocol === true) {
  fail("dangerousInsecureTransportProtocol is test-only and must never reach a release build.");
}
console.log(`Overlay ready: public key + createUpdaterArtifacts, endpoints ${
  overlay.plugins?.updater?.endpoints ? overlay.plugins.updater.endpoints.length : "inherited"
}`);

step("2/7 Signed NSIS build");
// The only child that may see the private key and password.
run("pnpm", ["tauri", "build", "--ci", "--config", "src-tauri/tauri.release.conf.json", "--bundles", "nsis"], {
  shell: true,
  env: signingEnv,
});

const rawInstaller = join(layout.nsisDir, `Maltese_${version}_x64-setup.exe`);
if (!existsSync(rawInstaller)) fail(`Missing NSIS installer ${rawInstaller}.`);
if (!existsSync(`${rawInstaller}.sig`)) {
  fail(
    `Missing ${basename(rawInstaller)}.sig. The signature environment or the overlay did not reach Tauri; ` +
      "do not generate latest.json or upload anything.",
  );
}

step("3/7 Signature gate (installer + embedded public key)");
run("node", ["scripts/verify-updater-signature.mjs", "--no-manifest", "--installer", rawInstaller, "--sig", `${rawInstaller}.sig`]);

const latestArgs = ["scripts/make-latest-json.mjs", "--notes-file", notesFile, "--no-msi"];
if (baseUrl) latestArgs.push("--base-url", baseUrl);
step("4/7 latest.json (verified against the .sig)");
run("node", latestArgs);

const stageDir = join(layout.root, "release", tag);
mkdirSync(stageDir, { recursive: true });
rmSync(join(stageDir, ".portable"), { recursive: true, force: true });
rmSync(join(stageDir, "plugins"), { recursive: true, force: true });

const assetBase = `Maltese-${version}-x64`;
const stagedInstaller = join(layout.nsisDir, `${assetBase}-setup.exe`);
if (!existsSync(stagedInstaller)) fail(`Missing staged installer ${stagedInstaller}.`);
const assets = [
  stagedInstaller,
  `${stagedInstaller}.sig`,
  join(layout.nsisDir, "latest.json"),
];

step("5/7 Portable zip, portable exe and preset plugins");
const portableExe = join(stageDir, "Maltese-assistant.exe");
copyFileSync(layout.appExe, portableExe);
assets.push(portableExe);

const portableStage = join(stageDir, ".portable");
mkdirSync(join(portableStage, "resources", "assets"), { recursive: true });
copyFileSync(layout.appExe, join(portableStage, "Maltese-assistant.exe"));
// target\release\resources is an empty shell on some builds; the pets always
// come from the repository assets or the portable zip ships an empty pet.
cpSync(join(layout.root, "assets", "pets"), join(portableStage, "resources", "assets", "pets"), { recursive: true });

// Official host plugins are rendered by the host React shell (`ui: "host"`) and only work
// with Preset trust. Ship them inside the portable `resources/plugins/` preset root
// (never as local-install ZIPs, which Local trust rejects with host_ui_reserved /
// reserved_plugin_id). NSIS gets the same preset directories via tauri.conf.json bundle.resources.
const portablePresetDir = join(portableStage, "resources", "plugins");
run("powershell", [
  "-NoProfile",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  "scripts/pack-plugins.ps1",
  "-OutputDir",
  portablePresetDir,
  "-SkipRepoBaseline",
]);
const presetManifestFile = "preset-baseline.json";
if (!existsSync(join(portablePresetDir, presetManifestFile))) {
  fail("Missing preset-baseline.json in portable preset root.");
}
for (const expected of ["video-automation", "relation", "orca-monitor", "douyin-open-cli", "sticker-pack"]) {
  if (!existsSync(join(portablePresetDir, expected, "plugin.json"))) {
    fail(`Missing preset plugin ${expected} in portable resources/plugins.`);
  }
}
for (const blockedId of [...RELEASE_EXCLUDED_PLUGINS, ...RELEASE_RETIRED_PLUGINS]) {
  const lower = blockedId.toLowerCase();
  const leaked = readdirSync(portablePresetDir).some(
    (name) => name.toLowerCase() === lower || name.toLowerCase() === `${lower}.zip`,
  );
  if (leaked) {
    fail(`${blockedId} must not ship with ${tag} (Item #138); preset plugin directory must contain presets only.`);
  }
}
if (readdirSync(portablePresetDir).some((name) => name.toLowerCase().endsWith(".zip"))) {
  fail("Preset plugin root must not contain local-install plugin .zip packages; official presets ship unpacked.");
}

const portableZip = join(stageDir, `maltese-assistant-${tag}-win64.zip`);
createZip(portableStage, portableZip);
assets.push(portableZip);
rmSync(portableStage, { recursive: true, force: true });

step("6/7 Checksums and Defender scan");
const checksumPath = join(stageDir, `SHA256SUMS-${tag}.txt`);
writeFileSync(
  checksumPath,
  assets
    .map((path) => `${sha256File(path)}  ${basename(path)}`)
    .sort()
    .join("\n") + "\n",
);
assets.push(checksumPath);

run("powershell", [
  "-NoProfile",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  "scripts/verify-release-artifacts.ps1",
  stagedInstaller,
  portableExe,
  portableZip,
], {});

step("7/7 Updater chain re-check (with latest.json)");
run("node", ["scripts/verify-updater-signature.mjs", "--require-manifest"]);

if (outputDir) {
  mkdirSync(outputDir, { recursive: true });
  for (const path of assets) copyFileSync(path, join(outputDir, basename(path)));
  console.log(`\nCopied ${assets.length} assets to ${outputDir}`);
}

if (!upload) {
  console.log(`\n✓ Built ${tag} without remote actions (${dryRun ? "--dry-run" : "--no-upload"}).`);
  console.log(`Staging: ${stageDir}`);
  console.log("Upload set:");
  for (const path of assets) console.log(`  ${basename(path)}  ${sha256File(path)}`);
  process.exit(0);
}

const revision = run("git", ["rev-parse", "HEAD"], { capture: true }).stdout.trim();
run("gh", ["release", "create", tag, "--repo", REPO, "--target", revision, "--draft", "--title", tag, "--notes-file", notesFile, ...assets]);
// An unpublished draft's tag may not exist yet, so fetch its assets by release ID.
const releaseId = run("gh", ["release", "view", tag, "--repo", REPO, "--json", "databaseId", "--jq", ".databaseId"], { capture: true }).stdout.trim();
const remote = JSON.parse(run("gh", ["api", `repos/${REPO}/releases/${releaseId}`], { capture: true }).stdout);
for (const path of assets) {
  const name = basename(path);
  const asset = remote.assets.find((entry) => entry.name === name);
  const digest = `sha256:${sha256File(path)}`;
  if (!asset || asset.state !== "uploaded" || asset.digest !== digest) {
    fail(`Uploaded asset verification failed for ${name}. The release remains a draft.`);
  }
}
run("gh", ["release", "edit", tag, "--repo", REPO, "--draft=false", "--latest"]);

console.log(`\n✓ Published ${tag}.`);
