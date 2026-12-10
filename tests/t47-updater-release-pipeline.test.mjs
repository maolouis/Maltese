// T-47 / Item #137：updater 公钥注入、`.sig` 与 latest.json 链路恢复的回归测试。
//
// 覆盖：真实现役密钥链对 v2.0.7 产物的验签（true / 单字节篡改 false / 全局签名）、
// latest.json 结构校验、prepare-release-config 公钥、指纹与覆盖层校验、
// install-latest 的校验和与 URL 边界（PowerShell 实测）、release-signing 的默认寻址。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  decodePublicKey,
  decodeSignature,
  installerNameVariants,
  verifyBufferSignature,
  verifyInstallerSignature,
  verifyManifest,
  verifyUpdaterArtifacts,
} from "../scripts/verify-updater-signature.mjs";
import { resolveLocalSigning } from "../scripts/release-signing.mjs";
import { createFixtureKeyPair, signFixture, writeFixtureManifest } from "./fixtures/minisign-fixture.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const prepareConfig = join(repo, "scripts", "prepare-release-config.mjs");
const verifier = join(repo, "scripts", "verify-updater-signature.mjs");
const installScript = join(repo, "scripts", "install-latest.ps1");
const installLibCases = join(repo, "tests", "fixtures", "install-latest-lib-cases.ps1");

// 真实产物位置可用环境变量覆盖，方便在别的机器上跑同一套断言。
const REAL_V207_DIR = process.env.MALTESE_V207_DIR ?? "E:/Maltese/release/v2.0.7";
const REAL_PUBKEY = process.env.MALTESE_UPDATER_PUBKEY_FILE ?? join(homedir(), ".tauri", "maltese", "updater.key.pub");
const realArtifactsAvailable =
  existsSync(join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe")) &&
  existsSync(join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe.sig")) &&
  existsSync(REAL_PUBKEY);

const skipReal = !realArtifactsAvailable && "v2.0.7 产物或本机公钥不可访问（本环境应可访问 E:\\Maltese\\release\\v2.0.7）";

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...options });
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 改一个字段再按 Tauri 的“整段 base64”形式写回，用来构造被篡改的 `.sig`。
function rewriteSignature(text, { trustedComment, globalSignature } = {}) {
  const lines = Buffer.from(text.trim(), "base64").toString("utf8").split(/\r?\n/).filter(Boolean);
  if (trustedComment !== undefined) lines[2] = `trusted comment: ${trustedComment}`;
  if (globalSignature !== undefined) lines[3] = Buffer.from(globalSignature).toString("base64");
  return Buffer.from(`${lines.join("\n")}\n`, "utf8").toString("base64");
}

test("现役公钥能验通 v2.0.7 的 .sig，单字节篡改后验签为 false", { skip: skipReal }, () => {
  const installer = join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe");
  const publicKey = decodePublicKey(readFileSync(REAL_PUBKEY, "utf8"), "本机公钥");
  assert.equal(publicKey.fingerprint, "DC178057E83D11F9");

  const data = readFileSync(installer);
  const signature = decodeSignature(readFileSync(`${installer}.sig`, "utf8"), "v2.0.7 .sig");
  assert.equal(verifyBufferSignature(data, signature, publicKey), true);

  const tampered = Buffer.from(data);
  tampered[Math.floor(tampered.length / 2)] ^= 0x01;
  assert.equal(verifyBufferSignature(tampered, signature, publicKey), false);
});

test("真实 v2.0.7 的 .sig 含 64 字节全局签名，trusted comment 覆盖校验通过", { skip: skipReal }, () => {
  const installer = join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe");
  const signature = decodeSignature(readFileSync(`${installer}.sig`, "utf8"), "v2.0.7 .sig");
  assert.equal(signature.globalSignature.length, 64);
  assert.match(signature.trustedCommentBody, /^timestamp:\d+/);
  assert.match(signature.trustedCommentBody, /file:Maltese_2\.0\.7_x64-setup\.exe/);

  const publicKey = decodePublicKey(readFileSync(REAL_PUBKEY, "utf8"), "本机公钥");
  const report = verifyInstallerSignature({ installerPath: installer, signaturePath: `${installer}.sig`, publicKey });
  assert.equal(report.trustedCommentValid, true);
});

test("真实 v2.0.7 的 .sig：篡改 trusted comment 或 global_signature 都必须报错", { skip: skipReal }, (t) => {
  const installer = join(REAL_V207_DIR, "Maltese-2.0.7-x64-setup.exe");
  const sigText = readFileSync(`${installer}.sig`, "utf8");
  const publicKey = decodePublicKey(readFileSync(REAL_PUBKEY, "utf8"), "本机公钥");
  const dir = tempDir(t, "t47-sig-tamper-");
  const valid = decodeSignature(sigText, "v2.0.7 .sig");

  const badComment = join(dir, "comment.sig");
  writeFileSync(badComment, rewriteSignature(sigText, { trustedComment: "timestamp:1\tfile:evil.exe" }));
  assert.throws(
    () => verifyInstallerSignature({ installerPath: installer, signaturePath: badComment, publicKey }),
    /trusted comment/i,
  );

  const flipped = Buffer.from(valid.globalSignature);
  flipped[flipped.length - 1] ^= 0x01;
  const badGlobal = join(dir, "global.sig");
  writeFileSync(badGlobal, rewriteSignature(sigText, { globalSignature: flipped }));
  assert.throws(
    () => verifyInstallerSignature({ installerPath: installer, signaturePath: badGlobal, publicKey }),
    /trusted comment/i,
  );

  // 第 4 行长度不对（不是 64 字节）在 decode 阶段就被拒绝。
  const shortGlobal = join(dir, "short.sig");
  writeFileSync(shortGlobal, rewriteSignature(sigText, { globalSignature: valid.globalSignature.subarray(0, 60) }));
  assert.throws(() => decodeSignature(readFileSync(shortGlobal, "utf8"), "short .sig"), /64 bytes/);
});

test("真实 v2.0.7 的 latest.json 与 .sig 一致，改一位签名就报不一致", { skip: skipReal }, (t) => {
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
  const brokenPath = join(tempDir(t, "t47-manifest-"), "latest.json");
  writeFileSync(brokenPath, JSON.stringify(broken));
  assert.throws(
    () => verifyManifest({ manifestPath: brokenPath, version: "2.0.7", signatureText, installerName: "Maltese-2.0.7-x64-setup.exe", publicKey }),
    /does not match the \.sig/,
  );
});

test("真实 v2.0.7 链路整体通过门禁脚本（含 exe 内嵌公钥与全局签名）", { skip: skipReal }, () => {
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
  assert.match(result.stdout, /trusted comment covered/);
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
  delete env.TAURI_UPDATER_INSECURE;
  delete env.TAURI_RELEASE_VERSION;
  return { ...env, MALTESE_SIGNING_KEY_DIR: join(root, "keydir"), ...extra };
}

// 单测用的是 fixture 指纹，所以要显式把期望指纹传进去（生产默认 DC178057E83D11F9）。
const fingerprintArgs = (keyPair) => ["--fingerprint", keyPair.fingerprint];

test("prepare-release-config 写入真实公钥并打开 createUpdaterArtifacts，且不带不安全传输开关", (t) => {
  const keyPair = createFixtureKeyPair();
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = prepareEnv(root, { TAURI_UPDATER_PUBKEY: keyPair.pubkeyText });

  const result = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(result.status, 0, result.stderr);

  const overlay = JSON.parse(readFileSync(join(root, "src-tauri/tauri.release.conf.json"), "utf8"));
  assert.equal(overlay.plugins.updater.pubkey, keyPair.pubkeyText);
  assert.equal(overlay.bundle.createUpdaterArtifacts, true);
  assert.equal(overlay.plugins.updater.dangerousInsecureTransportProtocol, undefined);

  const check = run(process.execPath, [prepareConfig, "--check", ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(check.status, 0, check.stderr);
});

test("prepare-release-config 拒绝空公钥、占位公钥、错指纹与与本机 .pub 不一致的公钥", (t) => {
  const keyPair = createFixtureKeyPair();
  const other = createFixtureKeyPair({ fingerprint: "FEDCBA9876543210" });
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const emptyKeyDir = tempDir(t, "t47-empty-keys-");

  const empty = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], {
    cwd: root,
    env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: "", MALTESE_SIGNING_KEY_DIR: emptyKeyDir }),
  });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /No local updater signing credentials|public key is empty/);

  const placeholder = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], {
    cwd: root,
    env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: "placeholder-not-a-key", MALTESE_SIGNING_KEY_DIR: emptyKeyDir }),
  });
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.stderr, /not a minisign public key/);

  const mismatch = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], {
    cwd: root,
    env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: other.pubkeyText }),
  });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /expected 0123456789ABCDEF/);

  // 同一指纹但不同密钥（= 本机 .pub 与显式公钥不是一对）：拒绝。
  const twin = createFixtureKeyPair({ fingerprint: keyPair.fingerprint });
  const mismatchPair = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], {
    cwd: root,
    env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: twin.pubkeyText }),
  });
  assert.equal(mismatchPair.status, 1);
  assert.match(mismatchPair.stderr, /does not match the local updater\.key\.pub/);

  // 不传 --fingerprint 时必须按生产指纹拒绝 fixture 密钥。
  const wrongChain = run(process.execPath, [prepareConfig], {
    cwd: root,
    env: prepareEnv(root, { TAURI_UPDATER_PUBKEY: keyPair.pubkeyText }),
  });
  assert.equal(wrongChain.status, 1);
  assert.match(wrongChain.stderr, /expected DC178057E83D11F9/);
  assert.equal(existsSync(join(root, "src-tauri/tauri.release.conf.json")), false);
});

test("prepare-release-config 默认拒绝 http 端点，只有显式测试开关才写入不安全传输", (t) => {
  const keyPair = createFixtureKeyPair();
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = prepareEnv(root, {
    TAURI_UPDATER_PUBKEY: keyPair.pubkeyText,
    TAURI_UPDATER_ENDPOINTS: "http://127.0.0.1:8788/latest.json",
  });

  const rejected = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /must use https/);

  const allowed = run(process.execPath, [prepareConfig, "--allow-insecure-transport", ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(allowed.status, 0, allowed.stderr);
  const overlay = JSON.parse(readFileSync(join(root, "src-tauri/tauri.release.conf.json"), "utf8"));
  assert.equal(overlay.plugins.updater.dangerousInsecureTransportProtocol, true);

  // 泄漏到发布检查必须被拦住。
  const check = run(process.execPath, [prepareConfig, "--check", ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /dangerousInsecureTransportProtocol/);
});

test("prepare-release-config --check 拦截非 https 端点与测试用 overlay.version", (t) => {
  const keyPair = createFixtureKeyPair();
  const root = overlayFixture({ pubkeyText: keyPair.pubkeyText });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = prepareEnv(root, { TAURI_UPDATER_PUBKEY: keyPair.pubkeyText });
  const write = run(process.execPath, [prepareConfig, ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(write.status, 0, write.stderr);

  const target = join(root, "src-tauri/tauri.release.conf.json");
  const overlay = JSON.parse(readFileSync(target, "utf8"));

  overlay.plugins.updater.endpoints = ["https://github.com/maolouis/Maltese/releases/latest/download/latest.json", "http://x.invalid/latest.json"];
  writeFileSync(target, JSON.stringify(overlay));
  const badEndpoint = run(process.execPath, [prepareConfig, "--check", ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(badEndpoint.status, 1);
  assert.match(badEndpoint.stderr, /endpoint is not a valid https URL/);

  overlay.plugins.updater.endpoints = ["https://github.com/maolouis/Maltese/releases/latest/download/latest.json"];
  overlay.version = "9.9.9";
  writeFileSync(target, JSON.stringify(overlay));
  const strayVersion = run(process.execPath, [prepareConfig, "--check", ...fingerprintArgs(keyPair)], { cwd: root, env });
  assert.equal(strayVersion.status, 1);
  assert.match(strayVersion.stderr, /unexpected test override/);

  const intended = run(process.execPath, [prepareConfig, "--check", ...fingerprintArgs(keyPair)], {
    cwd: root,
    env: { ...env, TAURI_RELEASE_VERSION: "9.9.9" },
  });
  assert.equal(intended.status, 0, intended.stderr);
});

test("verify-updater-signature 用 fixture 密钥识别缺公钥、缺 .sig、坏签名与错清单", (t) => {
  const root = tempDir(t, "t47-chain-");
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
  const base = {
    layout,
    version: "9.9.9",
    installerPath,
    signaturePath: `${installerPath}.sig`,
    installerName: "Maltese-9.9.9-x64-setup.exe",
    manifestPath,
    pubkeyText: keyPair.pubkeyText,
    expectedFingerprint: keyPair.fingerprint,
  };
  const report = verifyUpdaterArtifacts({ ...base, requireManifest: true });
  assert.equal(report.installer.tampered, false);
  assert.equal(report.installer.trustedCommentValid, true);
  assert.ok(report.appExe.offsets.length > 0);

  // 空公钥：直接拒绝（2.0.8–2.0.10 的空串发版就是这种情况）。
  assert.throws(
    () => verifyUpdaterArtifacts({ ...base, pubkeyText: "  " }),
    /public key is empty/i,
  );

  // 错指纹：拒绝。
  assert.throws(
    () => verifyUpdaterArtifacts({ ...base, expectedFingerprint: "0000000000000000" }),
    /Refusing to sign a release with a different key chain/,
  );

  // 缺 .sig：拒绝。
  assert.throws(
    () => verifyUpdaterArtifacts({ ...base, signaturePath: join(bundle, "missing.sig") }),
    /Missing updater signature/,
  );

  // 安装包被改一个字节：拒绝。
  const tamperedInstaller = Buffer.from(installerBytes);
  tamperedInstaller[0] ^= 0x01;
  writeFileSync(installerPath, tamperedInstaller);
  assert.throws(() => verifyUpdaterArtifacts({ ...base }), /does not verify against the public key/);
  writeFileSync(installerPath, installerBytes);

  // trusted comment 被改写：拒绝（全局签名覆盖它）。
  const badComment = rewriteSignature(signatureText, { trustedComment: "timestamp:0" });
  writeFileSync(`${installerPath}.sig`, `${badComment}\n`);
  assert.throws(() => verifyUpdaterArtifacts({ ...base }), /trusted comment/i);
  writeFileSync(`${installerPath}.sig`, `${signatureText}\n`);

  // exe 里没有公钥特征串：拒绝。
  writeFileSync(join(release, "maltese-assistant.exe"), "MZ no key here");
  assert.throws(() => verifyUpdaterArtifacts({ ...base }), /does not contain the public key/);

  // 清单签名被改写：拒绝。
  writeFileSync(join(release, "maltese-assistant.exe"), Buffer.concat([Buffer.from("MZ"), Buffer.from(keyPair.pubkeyText)]));
  writeFixtureManifest({ path: manifestPath, version: "9.9.9", signature: `${signatureText.slice(0, -8)}AAAAAAAA`, installerName: "Maltese-9.9.9-x64-setup.exe" });
  assert.throws(() => verifyUpdaterArtifacts({ ...base, requireManifest: true }), /does not match the \.sig/);

  // 清单 URL 不是 HTTPS：拒绝。
  writeFixtureManifest({
    path: manifestPath,
    version: "9.9.9",
    signature: signatureText,
    installerName: "Maltese-9.9.9-x64-setup.exe",
    baseUrl: "http://example.invalid/releases/download/v9.9.9",
  });
  assert.throws(() => verifyUpdaterArtifacts({ ...base, requireManifest: true }), /must use HTTPS/);
});

test("install-latest 的 URL/版本/校验和校验真实跑 PowerShell 通过", { skip: process.platform !== "win32" && "PowerShell 只在 Windows 上可跑" }, () => {
  const result = run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installLibCases, "-ScriptPath", installScript]);
  assert.equal(result.status, 0, result.stderr);
  const jsonLine = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const cases = JSON.parse(jsonLine);

  assert.equal(cases.httpsHost, "github.com");
  for (const key of [
    "rejectHttp",
    "rejectFileScheme",
    "rejectUntrustedHost",
    "rejectRelative",
    "rejectEmpty",
    "rejectEncodedSlash",
    "rejectAdsColon",
    "rejectVersionInjection",
    "rejectVersionPath",
    "rejectVersionSuffix",
  ]) {
    assert.equal(cases[key], true, `${key} 应该被拒绝`);
  }
  assert.equal(cases.assetName, "Maltese-2.0.10-x64-setup.exe");
  assert.equal(cases.versionOk, "v2.0.10");
  assert.equal(cases.versionPrerelease, "v2.0.11-beta.1");
  assert.equal(cases.matchUnderscore, "2.0.10");
  assert.equal(cases.matchHyphen, "2.0.7");
  assert.equal(cases.rejectBilliards, false);
  assert.equal(cases.rejectWideVersion, false);
  assert.equal(cases.rejectSigSuffix, false);
  assert.match(cases.sumPlain, /^a{64}$/);
  assert.match(cases.sumStar, /^b{64}$/, "`*` 前缀的二进制校验和行必须能解析");
  assert.equal(cases.sumMissing, "");
  assert.equal(cases.rejectMissingChecksum, true, "缺失校验和必须 fail-closed");
  assert.match(cases.missingChecksumMessage, /SHA256SUMS-v2\.0\.10\.txt 与 SHA256SUMS\.txt/, "报错必须给出真实校验和文件名");
  assert.doesNotMatch(cases.missingChecksumMessage, /\{0\}/, "模板占位符不能漏进用户可见文案");
  assert.equal(cases.allowUnverifiedReturnsFalse, true);
  assert.equal(cases.presentChecksumReturnsTrue, true);
  assert.equal(cases.rejectMismatch, true);
  assert.equal(cases.matchOk, true);
  assert.match(cases.bomHash, /^c{64}$/, "带 BOM 的 SHA256SUMS 必须能正确读出首行");
});

const installScriptHarness = join(repo, "tests", "fixtures", "install-latest-script-harness.ps1");

// 真正执行 install-latest.ps1：只把三个网络/外壳命令换成桩，其余校验逻辑全跑真实脚本。
function runInstallScriptCase(t, name) {
  const root = tempDir(t, `t47-install-${name}-`);
  const outJson = join(root, "result.json");
  const result = run(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      installScriptHarness,
      "-ScriptPath",
      installScript,
      "-FixtureDir",
      join(root, "fixture"),
      "-Case",
      name,
      "-WorkDir",
      join(root, "work"),
      "-OutJson",
      outJson,
    ],
    { timeout: 180000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(outJson), `harness 没有写结果文件；stderr=${result.stderr}`);
  return { report: JSON.parse(readFileSync(outJson, "utf8")), root };
}

test("install-latest.ps1 真实执行 -CheckOnly：下载、校验和回退与 fail-closed", { skip: process.platform !== "win32" && "Windows PowerShell 5.1 只在 Windows 上可跑" }, (t) => {
  // 1) 正常路径：连 Download 都走真实代码（PowerShell 5.1 下 Split-Path -LiteralPath -Leaf
  //    会报 Parameter set cannot be resolved，这条用例就是它的回归门禁）。
  const ok = runInstallScriptCase(t, "ok");
  assert.equal(ok.report.Ok, true, ok.report.Message);
  assert.match(ok.report.Output, /下载 Maltese-2\.0\.11-x64-setup\.exe/);
  assert.match(ok.report.Output, /哈希校验通过/);
  assert.match(ok.report.Output, /已下载并校验/);
  const downloaded = join(ok.root, "work", "maltese-install", "Maltese-2.0.11-x64-setup.exe");
  assert.ok(existsSync(downloaded), "Download 必须真的把安装包落到 %TEMP%\\maltese-install");
  assert.ok(readFileSync(downloaded).length > 0);

  // 2) 首个候选 404 时必须继续尝试 SHA256SUMS.txt（含 `*` 二进制前缀条目）。
  const fallback = runInstallScriptCase(t, "bare-only");
  assert.equal(fallback.report.Ok, true, fallback.report.Message);
  assert.match(fallback.report.Output, /哈希校验通过/);

  // 3) 两份校验和都没有目标条目：fail-closed，且报错用真实文件名而不是 {0} 模板。
  const missing = runInstallScriptCase(t, "missing-entry");
  assert.equal(missing.report.Threw, true);
  assert.match(missing.report.Message, /SHA256SUMS-v2\.0\.11\.txt 与 SHA256SUMS\.txt/);
  assert.doesNotMatch(missing.report.Message, /\{0\}/);

  // 4) 哈希对不上直接失败，不能"下载完就装"。
  const tampered = runInstallScriptCase(t, "tampered");
  assert.equal(tampered.report.Threw, true);
  assert.match(tampered.report.Message, /哈希不匹配/);

  // 5) 只有显式 -AllowUnverified 才允许跳过，且输出必须明说未校验。
  const skipped = runInstallScriptCase(t, "allow-unverified");
  assert.equal(skipped.report.Ok, true, skipped.report.Message);
  assert.match(skipped.report.Output, /已下载但未校验（-AllowUnverified）/);
  assert.doesNotMatch(skipped.report.Output, /已下载并校验/);

  // 6) README 的 `irm ... | iex`：没有 $PSScriptRoot、cwd 是空白目录，
  //    脚本必须自包含；安装动作由 Start-Process 桩挡掉。
  const iex = runInstallScriptCase(t, "iex");
  assert.equal(iex.report.Ok, true, iex.report.Message);
  assert.match(iex.report.Output, /哈希校验通过/);
  assert.match(iex.report.Output, /静默安装/);
  assert.doesNotMatch(iex.report.Output, /Join-Path|PSScriptRoot/);
});

function readInstallerPattern() {
  const text = readFileSync(installScript, "utf8");
  const match = /\$script:ReleaseInstallerPattern = '([^']+)'/.exec(text);
  assert.ok(match, "install-latest.ps1 缺少 ReleaseInstallerPattern");
  return new RegExp(match[1]);
}

test("install-latest 的安装包正则严格限定 semver 且同时认下划线与连字符", () => {
  const pattern = readInstallerPattern();
  assert.match("Maltese_2.0.10_x64-setup.exe", pattern);
  assert.match("Maltese-2.0.7-x64-setup.exe", pattern);
  assert.match("Maltese_2.0.11-beta.1_x64-setup.exe", pattern);
  assert.doesNotMatch("Maltese-assistant.exe", pattern);
  assert.doesNotMatch("Maltese_2.0.10_x64-setup.exe.sig", pattern);
  assert.doesNotMatch("Maltese_2.0.10 beta_x64-setup.exe", pattern);
  assert.doesNotMatch("Maltese_2.0_x64-setup.exe", pattern);
  const named = pattern.exec("Maltese_2.0.10_x64-setup.exe");
  assert.equal(named?.groups?.ver, "2.0.10");
});

test("install-latest 先找带版本号的校验和，再退回 SHA256SUMS.txt，并注明手动桥接", () => {
  const script = readFileSync(installScript, "utf8");
  assert.match(script, /@\("SHA256SUMS-\{0\}\.txt", "SHA256SUMS\.txt"\)/);
  assert.ok(script.indexOf('"SHA256SUMS-{0}.txt"') < script.indexOf('"SHA256SUMS.txt"'));
  assert.match(script, /2\.0\.8–2\.0\.10[\s\S]*桥接/);
  assert.match(script, /\[switch\]\$AllowUnverified/);
});

test("install-latest.ps1 单文件自包含，iex 不依赖同目录辅助脚本", () => {
  const script = readFileSync(installScript, "utf8");
  // P1-5：README 的 `irm ... | iex` 没有 $PSScriptRoot，绝不能 dot-source 外部文件。
  assert.equal(existsSync(join(repo, "scripts", "install-latest-lib.ps1")), false, "辅助库必须已内联删除");
  assert.doesNotMatch(script, /^\. \(Join-Path/m, "不允许 dot-source 外部脚本");
  assert.doesNotMatch(script, /install-latest-lib\.ps1/);
  // -LoadOnly 必须在 $ErrorActionPreference/网络流程之前返回。
  assert.match(script, /\[switch\]\$LoadOnly/);
  const loadOnlyAt = script.indexOf("if ($LoadOnly) { return }");
  assert.ok(loadOnlyAt > 0, "缺少 -LoadOnly 早退");
  assert.ok(loadOnlyAt < script.indexOf('$ErrorActionPreference = "Stop"'), "-LoadOnly 早退必须在主流程之前");
  assert.ok(loadOnlyAt > script.indexOf("function Assert-ChecksumMatches"), "-LoadOnly 必须在纯函数定义之后");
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

test("release.mjs 只在构建子进程里传私钥，其余子进程走剥离机密的 safeEnv", () => {
  const text = readFileSync(join(repo, "scripts", "release.mjs"), "utf8");
  // P1-4：绝不再把私钥/口令写进 process.env。
  assert.doesNotMatch(text, /Object\.assign\(process\.env/);
  assert.match(text, /let signingEnv;/);
  assert.match(text, /const SECRET_ENV_KEYS = \["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"\];/);
  assert.match(text, /for \(const key of SECRET_ENV_KEYS\) delete safeEnv\[key\];/);
  assert.match(text, /env: options\.env \?\? safeEnv,/);
  // P2-1：只有 pnpm 走 shell，其余子命令不再经 cmd.exe 拆参数。
  assert.doesNotMatch(text, /shell: process\.platform === "win32"/);
  assert.equal((text.match(/run\("pnpm"/g) ?? []).length, 1);
  assert.match(text, /run\("pnpm",[\s\S]{0,240}?shell: true,\s*\n\s*env: signingEnv,/);
  // P2-4：只发 NSIS 时禁止把残留 MSI 写进 latest.json。
  assert.match(text, /"--no-msi"/);
  // P2-1：--output-dir 缺参数直接报错。
  assert.match(text, /--output-dir needs a directory path/);
});

test("release-signing 默认寻址解析 %USERPROFILE%\\.tauri\\maltese\\ 布局", (t) => {
  const home = tempDir(t, "t47-home-");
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
