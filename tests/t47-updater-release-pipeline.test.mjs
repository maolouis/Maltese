// T-47 / Item #137：updater 公钥注入、`.sig` 与 latest.json 链路恢复的回归测试。
//
// 覆盖：真实现役密钥链对 v2.0.7 产物的验签（true / 单字节篡改 false）、
// latest.json 结构校验、prepare-release-config 公钥与覆盖层校验、
// install-latest.ps1 的双命名与校验和兼容、release-signing 的默认寻址。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  decodePublicKey,
  decodeSignature,
  installerNameVariants,
  verifyBufferSignature,
  verifyManifest,
  verifyUpdaterArtifacts,
} from "../scripts/verify-updater-signature.mjs";
import { resolveLocalSigning } from "../scripts/release-signing.mjs";
import { createFixtureKeyPair, signFixture, writeFixtureManifest } from "./fixtures/minisign-fixture.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const prepareConfig = join(repo, "scripts", "prepare-release-config.mjs");
const verifier = join(repo, "scripts", "verify-updater-signature.mjs");

// 真实产物位置可用环境变量覆盖，方便在别的机器上跑同一套断言。
const REAL_V207_DIR = process.env.MALTESE_V207_DIR ?? "E:/Maltese/release/v2.0.7";
const REAL_PUBKEY = process.env.MALTESE_UPDATER_PUBKEY_FILE ?? join(homedir(), ".tauri", "maltese", "updater.key.pub");
const realArtifactsAvailable =
  existsSync(join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe")) &&
  existsSync(join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe.sig")) &&
  existsSync(REAL_PUBKEY);

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...options });
}

test("现役公钥能验通 v2.0.7 的 .sig，单字节篡改后验签为 false", { skip: !realArtifactsAvailable && "v2.0.7 产物或本机公钥不可访问（本环境应可访问 E:\\Maltese\\release\\v2.0.7）" }, () => {
  const installer = join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe");
  const signaturePath = `${installer}.sig`;
  const publicKey = decodePublicKey(readFileSync(REAL_PUBKEY, "utf8"), "本机公钥");
  assert.equal(publicKey.fingerprint, "DC178057E83D11F9");

  const data = readFileSync(installer);
  const signature = decodeSignature(readFileSync(signaturePath, "utf8"), "v2.0.7 .sig");
  assert.equal(verifyBufferSignature(data, signature, publicKey), true);

  const tampered = Buffer.from(data);
  tampered[Math.floor(tampered.length / 2)] ^= 0x01;
  assert.equal(verifyBufferSignature(tampered, signature, publicKey), false);
});

test("真实 v2.0.7 的 latest.json 与 .sig 一致，改一位签名就报不一致", { skip: !realArtifactsAvailable && "v2.0.7 产物或本机公钥不可访问" }, () => {
  const installer = join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe");
  const manifestPath = join(REAL_V207_DIR, "latest.json");
  const signatureText = readFileSync(`${installer}.sig`, "utf8");
  const publicKey = decodePublicKey(readFileSync(REAL_PUBKEY, "utf8"), "本机公钥");

  verifyManifest({
    manifestPath,
    version: "2.0.7",
    signatureText,
    installerName: "Maltese-2.0.7-x64-setup.exe",
    publicKey,
  });

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const broken = structuredClone(manifest);
  const original = broken.platforms["windows-x86_64-nsis"].signature;
  broken.platforms["windows-x86_64-nsis"].signature = `${original.slice(0, -4)}AAAA`;
  const brokenPath = join(mkdtempSync(join(tmpdir(), "t47-manifest-")), "latest.json");
  writeFileSync(brokenPath, JSON.stringify(broken));
  assert.throws(
    () => verifyManifest({ manifestPath: brokenPath, version: "2.0.7", signatureText, installerName: "Maltese-2.0.7-x64-setup.exe", publicKey }),
    /does not match the \.sig/,
  );
});

test("真实 v2.0.7 链路整体通过门禁脚本（含 exe 内嵌公钥）", { skip: !realArtifactsAvailable && "v2.0.7 产物或本机公钥不可访问" }, () => {
  const result = run(process.execPath, [
    verifier,
    "--installer", join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe"),
    "--sig", join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe.sig"),
    "--app-exe", join(REAL_V207_DIR, "Maltese-assistant.exe"),
    "--latest-json", join(REAL_V207_DIR, "latest.json"),
    "--pubkey-file", REAL_PUBKEY,
    "--version", "2.0.7",
    "--require-manifest",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS/);
  assert.match(result.stdout, /embeds the public key/);
});

function overlayFixture({ pubkeyText }) {
  const root = mkdtempSync(join(tmpdir(), "t47-overlay-"));
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  mkdirSync(join(root, "keydir"), { recursive: true });
  writeFileSync(join(root, "src-tauri/tauri.conf.json"), JSON.stringify({ version: "2.0.10" }));
  writeFileSync(join(root, "keydir/updater.key.pub"), `${pubkeyText}\n`);
  writeFileSync(join(root, "keydir/updater.key"), "fixture-private-key\n");
  return root;
}

function prepareEnv(root, extra = {}) {
  const env = { ...process.env };
  delete env.MALTESE_SIGNING_CONFIG;
  delete env.FOCUSD_SIGNING_CONFIG;
  delete env.TAURI_UPDATER_ENDPOINTS;
  return { ...env, MALTESE_SIGNING_KEY_DIR: join(root, "keydir"), ...extra };
}

test("prepare-release-config 写入真实公钥并打开 createUpdaterArtifacts，且不带不安全传输开关", () => {
  const keyPair = createFixtureKeyPair();
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  const result = run(process.execPath, [prepareConfig], { cwd: root, env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: keyPair.pubkeyText }) });
  assert.equal(result.status, 0, result.stderr);

  const overlay = JSON.parse(readFileSync(join(root, "src-tauri/tauri.release.conf.json"), "utf8"));
  assert.equal(overlay.plugins.updater.pubkey, keyPair.pubkeyText);
  assert.equal(overlay.bundle.createUpdaterArtifacts, true);
  assert.equal(overlay.plugins.updater.dangerousInsecureTransportProtocol, undefined);

  const check = run(process.execPath, [prepareConfig, "--check"], { cwd: root, env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: keyPair.pubkeyText }) });
  assert.equal(check.status, 0, check.stderr);
});

test("prepare-release-config 拒绝空公钥、占位公钥与与本机 .pub 不一致的公钥", () => {
  const keyPair = createFixtureKeyPair();
  const other = createFixtureKeyPair({ fingerprint: "FEDCBA9876543210" });
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  const emptyKeyDir = mkdtempSync(join(tmpdir(), "t47-empty-keys-"));

  const empty = run(process.execPath, [prepareConfig], { cwd: root, env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: "", MALTESE_SIGNING_KEY_DIR: emptyKeyDir }) });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /No local updater signing credentials|public key is empty/);

  const placeholder = run(process.execPath, [prepareConfig], { cwd: root, env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: "placeholder-not-a-key", MALTESE_SIGNING_KEY_DIR: emptyKeyDir }) });
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.stderr, /not a minisign public key/);

  const mismatch = run(process.execPath, [prepareConfig], { cwd: root, env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: other.pubkeyText }) });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match the local updater\.key\.pub/);
  assert.equal(existsSync(join(root, "src-tauri/tauri.release.conf.json")), false);
});

test("prepare-release-config 默认拒绝 http 端点，只有显式测试开关才写入不安全传输", () => {
  const keyPair = createFixtureKeyPair();
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  const env = prepareEnv(root, {
    TAURI_UPDATER_PUBKEY: keyPair.pubkeyText,
    TAURI_UPDATER_ENDPOINTS: "http://127.0.0.1:8788/latest.json",
  });

  const rejected = run(process.execPath, [prepareConfig], { cwd: root, env });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /must use https/);

  const allowed = run(process.execPath, [prepareConfig, "--allow-insecure-transport"], { cwd: root, env });
  assert.equal(allowed.status, 0, allowed.stderr);
  const overlay = JSON.parse(readFileSync(join(root, "src-tauri/tauri.release.conf.json"), "utf8"));
  assert.equal(overlay.plugins.updater.dangerousInsecureTransportProtocol, true);

  // 泄漏到发布检查必须被拦住。
  const check = run(process.execPath, [prepareConfig, "--check"], { cwd: root, env });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /dangerousInsecureTransportProtocol/);
});

test("verify-updater-signature 用 fixture 密钥识别缺公钥、坏签名与错清单", () => {
  const root = mkdtempSync(join(tmpdir(), "t47-chain-"));
  const bundle = join(root, "bundle");
  const release = join(root, "target", "release");
  mkdirSync(bundle, { recursive: true });
  mkdirSync(release, { recursive: true });
  const keyPair = createFixtureKeyPair();
  const installerBytes = Buffer.from("fixture installer");
  const installerPath = join(bundle, "Maltese-9.9.9-x64-setup.exe");
  writeFileSync(installerPath, installerBytes);
  const signatureText = signFixture({ keyPair, data: installerBytes });
  writeFileSync(`${installerPath}.sig`, `${signatureText}\n`);
  writeFileSync(join(release, "maltese-assistant.exe"), Buffer.concat([Buffer.from("MZ"), Buffer.from(keyPair.pubkeyText)]));
  const manifestPath = join(bundle, "latest.json");
  writeFixtureManifest({ path: manifestPath, version: "9.9.9", signature: signatureText, installerName: "Maltese-9.9.9-x64-setup.exe" });

  const layout = { root, nsisDir: bundle, msiDir: join(root, "msi"), appExe: join(release, "maltese-assistant.exe") };
  const report = verifyUpdaterArtifacts({
    layout,
    version: "9.9.9",
    installerPath,
    signaturePath: `${installerPath}.sig`,
    installerName: "Maltese-9.9.9-x64-setup.exe",
    manifestPath,
    requireManifest: true,
    pubkeyText: keyPair.pubkeyText,
    expectedFingerprint: keyPair.fingerprint,
  });
  assert.equal(report.installer.tampered, false);
  assert.ok(report.appExe.offsets.length > 0);

  // 空公钥：直接拒绝（2.0.8–2.0.10 的空串发版就是这种情况）。
  assert.throws(
    () => verifyUpdaterArtifacts({ layout, version: "9.9.9", installerPath, signaturePath: `${installerPath}.sig`, manifestPath, pubkeyText: "  ", expectedFingerprint: keyPair.fingerprint }),
    /public key is empty/i,
  );

  // exe 里没有公钥特征串：拒绝。
  writeFileSync(join(release, "maltese-assistant.exe"), "MZ no key here");
  assert.throws(
    () => verifyUpdaterArtifacts({ layout, version: "9.9.9", installerPath, signaturePath: `${installerPath}.sig`, manifestPath, pubkeyText: keyPair.pubkeyText, expectedFingerprint: keyPair.fingerprint }),
    /does not contain the public key/,
  );

  // 清单签名被改写：拒绝。
  writeFileSync(join(release, "maltese-assistant.exe"), Buffer.concat([Buffer.from("MZ"), Buffer.from(keyPair.pubkeyText)]));
  writeFixtureManifest({ path: manifestPath, version: "9.9.9", signature: `${signatureText.slice(0, -8)}AAAAAAAA`, installerName: "Maltese-9.9.9-x64-setup.exe" });
  assert.throws(
    () => verifyUpdaterArtifacts({ layout, version: "9.9.9", installerPath, signaturePath: `${installerPath}.sig`, manifestPath, requireManifest: true, pubkeyText: keyPair.pubkeyText, expectedFingerprint: keyPair.fingerprint }),
    /does not match the \.sig/,
  );
});

function readInstallerPattern() {
  const text = readFileSync(join(repo, "scripts", "install-latest.ps1"), "utf8");
  const match = /\$installerPattern = '([^']+)'/.exec(text);
  assert.ok(match, "install-latest.ps1 缺少 $installerPattern");
  return new RegExp(match[1]);
}

test("install-latest.ps1 的兜底匹配同时认下划线与连字符两种安装包命名", () => {
  const pattern = readInstallerPattern();
  assert.match("Maltese_2.0.10_x64-setup.exe", pattern);
  assert.match("Maltese-2.0.7-x64-setup.exe", pattern);
  assert.match("Maltese_2.0.11_x64-setup.exe", pattern);
  assert.doesNotMatch("Maltese-assistant.exe", pattern);
  assert.doesNotMatch("Maltese_2.0.10_x64-setup.exe.sig", pattern);
  assert.equal(/^Maltese_2\.0\.10_x64-setup\.exe$/.exec("Maltese_2.0.10_x64-setup.exe")?.[0], "Maltese_2.0.10_x64-setup.exe");
  const named = pattern.exec("Maltese_2.0.10_x64-setup.exe");
  assert.equal(named?.groups?.ver, "2.0.10");
});

test("install-latest.ps1 先找带版本号的校验和，再退回 SHA256SUMS.txt", () => {  const text = readFileSync(join(repo, "scripts", "install-latest.ps1"), "utf8");
  const candidates = /@\("SHA256SUMS-\{0\}\.txt", "SHA256SUMS\.txt"\)/.test(text);
  assert.ok(candidates, "校验和候选顺序应为 SHA256SUMS-v<ver>.txt → SHA256SUMS.txt");
  const versionedFirst = text.indexOf('"SHA256SUMS-{0}.txt"') < text.indexOf('"SHA256SUMS.txt"');
  assert.ok(versionedFirst);
  assert.match(text, /2\.0\.8–2\.0\.10[\s\S]*桥接/);
});

test("latest.json 可以指向 NSIS 原名或 ASCII 暂存名，二者视为同一产物", () => {
  assert.deepEqual(installerNameVariants("Maltese_2.0.11_x64-setup.exe"), [
    "Maltese_2.0.11_x64-setup.exe",
    "Maltese-2.0.11-x64-setup.exe",
  ]);
  assert.deepEqual(installerNameVariants("Maltese-2.0.11-x64-setup.exe"), [
    "Maltese-2.0.11-x64-setup.exe",
    "Maltese_2.0.11_x64-setup.exe",
  ]);
  assert.deepEqual(installerNameVariants("Maltese-assistant.exe"), ["Maltese-assistant.exe"]);
});

test("release-signing 默认寻址解析 %USERPROFILE%\\.tauri\\maltese\\ 布局", () => {
  const home = mkdtempSync(join(tmpdir(), "t47-home-"));
  const keyDir = join(home, ".tauri", "maltese");
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, "updater.key.pub"), "  pub-from-layout\n");
  writeFileSync(join(keyDir, "updater.key"), "key-from-layout\n");
  writeFileSync(join(keyDir, "password.txt"), "plain-password\n");

  const resolved = resolveLocalSigning({}, { homeDir: home });
  assert.equal(resolved.publicKeyPath, join(keyDir, "updater.key.pub"));
  assert.equal(resolved.privateKeyPath, join(keyDir, "updater.key"));
  assert.equal(resolved.passwordPath, join(keyDir, "password.txt"));
});
