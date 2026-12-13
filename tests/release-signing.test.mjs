import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { loadSigningEnvironment, resolveLocalSigning, resolveUpdaterPublicKey } from "../scripts/release-signing.mjs";

// 每个用例都造临时密钥目录，跑完统一清掉。
after(() => {
  for (const entry of readdirSync(tmpdir())) {
    if (entry.startsWith("focusd-signing-")) {
      rmSync(join(tmpdir(), entry), { recursive: true, force: true });
    }
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "focusd-signing-test-"));
  const config = {
    schemaVersion: 1,
    privateKeyPath: join(root, "private.key"),
    publicKeyPath: join(root, "public.key.pub"),
    passwordFile: join(root, "password.dpapi"),
  };
  writeFileSync(config.privateKeyPath, "encrypted fixture key");
  writeFileSync(config.publicKeyPath, "  fixture public key\n");
  writeFileSync(config.passwordFile, "encrypted fixture password");
  const configPath = join(root, "release.json");
  writeFileSync(configPath, JSON.stringify(config));
  return { root, config, configPath };
}

test("a machine without local credentials retains explicit CI configuration", () => {
  const env = { TAURI_UPDATER_PUBKEY: "CI public key", TAURI_SIGNING_PRIVATE_KEY: "CI private key", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
  assert.deepEqual(loadSigningEnvironment(env, { configPath: "not-present.json" }), env);
});

test("an explicitly selected key never mixes with a different local key pair", () => {
  const { configPath } = fixture();
  const env = { TAURI_UPDATER_PUBKEY: "another public key" };
  assert.deepEqual(loadSigningEnvironment(env, { configPath, decryptPassword: () => { throw new Error("must not decrypt"); } }), env);
});

test("local signing loads the public key and private-key content without exposing it", () => {
  const { config, configPath } = fixture();
  const env = { OTHER_SETTING: "retained" };
  const result = loadSigningEnvironment(env, {
    configPath,
    decryptPassword: (path) => {
      assert.equal(path, config.passwordFile);
      return "unlocked fixture password";
    },
  });
  assert.equal(result.TAURI_UPDATER_PUBKEY, "fixture public key");
  // Tauri only reads the key content; a bare path silently yields an unsigned build.
  assert.equal(result.TAURI_SIGNING_PRIVATE_KEY, "encrypted fixture key");
  assert.equal(result.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "unlocked fixture password");
  assert.equal(result.OTHER_SETTING, "retained");
  assert.deepEqual(env, { OTHER_SETTING: "retained" });
});

test("explicitly empty signing passwords do not trigger interactive decryption", () => {
  const { configPath } = fixture();
  const result = loadSigningEnvironment({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" }, {
    configPath,
    decryptPassword: () => { throw new Error("must not decrypt"); },
  });
  assert.equal(result.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "");
});

test("missing key files fail before starting a build", () => {
  const { config, configPath, root } = fixture();
  config.privateKeyPath = join(root, "missing.key");
  writeFileSync(configPath, JSON.stringify(config));
  assert.throws(() => loadSigningEnvironment({}, { configPath }), /privateKeyPath/);
});

test("an empty public key cannot produce a release with updates disabled", () => {
  const { config, configPath } = fixture();
  writeFileSync(config.publicKeyPath, "\n");
  assert.throws(() => loadSigningEnvironment({}, { configPath }), /public key is empty/);
});

test("Windows password decryption errors stop the release", () => {
  const { configPath } = fixture();
  assert.throws(() => loadSigningEnvironment({}, {
    configPath,
    decryptPassword: () => { throw new Error("fixture DPAPI failure"); },
  }), /fixture DPAPI failure/);
});

test("a missing local configuration fails closed instead of shipping an empty pubkey", () => {
  const root = mkdtempSync(join(tmpdir(), "focusd-signing-empty-"));
  assert.throws(
    () => loadSigningEnvironment({}, { homeDir: root }),
    /No local updater signing credentials found[\s\S]*updater\.key\.pub/,
  );
  assert.throws(() => resolveLocalSigning({}, { homeDir: root }), /No local updater signing credentials found/);
});

test("the default %USERPROFILE%\\.tauri\\maltese layout resolves without environment variables", () => {
  const home = mkdtempSync(join(tmpdir(), "focusd-signing-home-"));
  const keyDir = join(home, ".tauri", "maltese");
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, "updater.key.pub"), "  base64-public-key\n");
  writeFileSync(join(keyDir, "updater.key"), "base64-private-key\n");
  writeFileSync(join(keyDir, "password.txt"), "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n");

  const resolved = resolveLocalSigning({}, { homeDir: home });
  assert.equal(resolved.source, keyDir);
  assert.equal(resolveUpdaterPublicKey({}, { homeDir: home }), "base64-public-key");

  const env = loadSigningEnvironment({}, { homeDir: home });
  assert.equal(env.TAURI_UPDATER_PUBKEY, "base64-public-key");
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, "base64-private-key");
  // password.txt is a plain-text password, not a DPAPI blob.
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
});

test("an explicitly configured key directory wins over the default home layout", () => {
  const root = mkdtempSync(join(tmpdir(), "focusd-signing-keydir-"));
  writeFileSync(join(root, "updater.key.pub"), "explicit-public-key\n");
  writeFileSync(join(root, "updater.key"), "explicit-private-key\n");
  const env = loadSigningEnvironment({}, { keyDir: root });
  assert.equal(env.TAURI_UPDATER_PUBKEY, "explicit-public-key");
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, "explicit-private-key");
  // No password file: an unencrypted key still gets an explicit empty password.
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "");
});

test("MALTESE_SIGNING_KEY_DIR redirects the search without touching the home layout", () => {
  const root = mkdtempSync(join(tmpdir(), "focusd-signing-envdir-"));
  writeFileSync(join(root, "updater.key.pub"), "env-public-key\n");
  writeFileSync(join(root, "updater.key"), "env-private-key\n");
  assert.equal(resolveLocalSigning({ MALTESE_SIGNING_KEY_DIR: root }).source, root);
});
