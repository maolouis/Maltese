import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { createFixtureKeyPair, signFixture } from "./fixtures/minisign-fixture.mjs";

const script = fileURLToPath(new URL("../scripts/make-latest-json.mjs", import.meta.url));
const VERSION = "0.2.12";

// 每个用例都会造一个临时仓库；跑完统一清掉，不留残留。
after(() => {
  for (const entry of readdirSync(tmpdir())) {
    if (entry.startsWith("focusd-manifest-test-")) {
      rmSync(join(tmpdir(), entry), { recursive: true, force: true });
    }
  }
});

// The manifest gate verifies a real minisign signature, so the fixture signs
// the fake installers with a throwaway Ed25519 key pair.
function fixture({ msiSignature = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "focusd-manifest-test-"));
  const nsis = join(root, "src-tauri/target/release/bundle/nsis");
  const msi = join(root, "src-tauri/target/release/bundle/msi");
  mkdirSync(nsis, { recursive: true });
  mkdirSync(msi, { recursive: true });
  mkdirSync(join(root, "docs/releases"), { recursive: true });
  writeFileSync(join(root, "src-tauri/tauri.conf.json"), JSON.stringify({ version: VERSION }));
  writeFileSync(join(root, "docs/releases/v0.2.12.md"), "Fixture release notes");

  const keyPair = createFixtureKeyPair();
  const pubkeyPath = join(root, "fixture.key.pub");
  writeFileSync(pubkeyPath, `${keyPair.pubkeyText}\n`);

  const installerName = `fly-island_${VERSION}_x64-setup.exe`;
  const installerBytes = Buffer.from("fixture NSIS installer bytes");
  writeFileSync(join(nsis, installerName), installerBytes);
  writeFileSync(join(nsis, `${installerName}.sig`), `${signFixture({ keyPair, data: installerBytes })}\n`);

  // The shipped exe must embed the public key string.
  mkdirSync(join(root, "src-tauri/target/release"), { recursive: true });
  writeFileSync(
    join(root, "src-tauri/target/release/maltese-assistant.exe"),
    Buffer.concat([Buffer.from("MZ fixture app exe\n"), Buffer.from(keyPair.pubkeyText, "utf8"), Buffer.from("\n")]),
  );

  const msiName = `fly-island_${VERSION}_x64_en-US.msi`;
  const msiBytes = Buffer.from("fixture msi");
  writeFileSync(join(msi, msiName), msiBytes);
  if (msiSignature) {
    writeFileSync(join(msi, `${msiName}.sig`), `${signFixture({ keyPair, data: msiBytes })}\n`);
  }
  return { root, manifest: join(nsis, "latest.json"), pubkeyPath, fingerprint: keyPair.fingerprint };
}

function runManifest(root, args = []) {
  const fixtureEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "CARGO_TARGET_DIR"),
  );
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", env: fixtureEnv });
}

test("NSIS and MSI users receive the matching installer format and signature", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture();
  const result = runManifest(root, ["--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(output.version, VERSION);
  assert.equal(output.notes, "Fixture release notes");
  const nsisSignature = readFileSync(join(root, "src-tauri/target/release/bundle/nsis/Maltese-0.2.12-x64-setup.exe.sig"), "utf8").trim();
  assert.equal(output.platforms["windows-x86_64-nsis"].signature, nsisSignature);
  assert.match(output.platforms["windows-x86_64-nsis"].url, /v0\.2\.12\/Maltese-0\.2\.12-x64-setup\.exe$/);
  assert.match(output.platforms["windows-x86_64-msi"].signature, /^[A-Za-z0-9+/=]+$/);
  assert.match(output.platforms["windows-x86_64-msi"].url, /v0\.2\.12\/Maltese-0\.2\.12-x64\.msi$/);
  assert.deepEqual(output.platforms["windows-x86_64"], output.platforms["windows-x86_64-nsis"]);
});

test("an unsigned MSI stops manifest generation instead of redirecting MSI users to NSIS", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture({ msiSignature: false });
  const result = runManifest(root, ["--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing signed MSI/);
  assert.equal(existsSync(manifest), false);
});

test("public download URLs must use HTTPS", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture();
  const result = runManifest(root, ["--base-url", "http://example.com", "--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /valid HTTPS URL/);
  assert.equal(existsSync(manifest), false);
});

test("a signature that does not match the installer blocks latest.json", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture();
  const installer = join(root, "src-tauri/target/release/bundle/nsis/fly-island_0.2.12_x64-setup.exe");
  const otherKey = createFixtureKeyPair({ fingerprint: "FEDCBA9876543210" });
  writeFileSync(`${installer}.sig`, `${signFixture({ keyPair: otherKey, data: readFileSync(installer) })}\n`);
  const result = runManifest(root, ["--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /signature was made by key id|does not verify/);
  assert.equal(existsSync(manifest), false);
});

test("an exe without the embedded public key blocks latest.json", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture();
  writeFileSync(join(root, "src-tauri/target/release/maltese-assistant.exe"), "MZ exe without any key");
  const result = runManifest(root, ["--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not contain the public key/);
  assert.equal(existsSync(manifest), false);
});

test("--no-msi keeps a leftover MSI out of latest.json", () => {
  const { root, manifest, pubkeyPath, fingerprint } = fixture();
  const result = runManifest(root, ["--no-msi", "--pubkey-file", pubkeyPath, "--fingerprint", fingerprint]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(output.platforms["windows-x86_64-msi"], undefined);
  assert.ok(output.platforms["windows-x86_64-nsis"]);
});
