// Test helpers that mint real minisign material for the updater pipeline.
//
// The fixtures use the same construction Tauri does (Ed25519 over a
// BLAKE2b-512 prehash, Tauri's base64-wrapped public key/signature files), so a
// passing fixture exercises the production verification code instead of a stub.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const FIXTURE_FINGERPRINT = "0123456789ABCDEF";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function keyIdBytes(fingerprint = FIXTURE_FINGERPRINT) {
  return Buffer.from(fingerprint.match(/../g).reverse().join(""), "hex");
}

// Tauri stores the whole two-line minisign public key file, base64 encoded.
export function createFixtureKeyPair({ fingerprint = FIXTURE_FINGERPRINT, dir } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(ED25519_SPKI_PREFIX.length);
  const keyId = keyIdBytes(fingerprint);
  const payload = Buffer.concat([Buffer.from("Ed", "latin1"), keyId, raw]);
  const pubFile = `untrusted comment: minisign public key: ${fingerprint}\n${payload.toString("base64")}\n`;
  const pubkeyText = Buffer.from(pubFile, "utf8").toString("base64");
  if (dir) {
    writeFileSync(join(dir, "updater.key.pub"), `${pubkeyText}\n`);
    writeFileSync(join(dir, "updater.key"), "fixture-private-key\n");
    writeFileSync(join(dir, "password.txt"), "fixture-password\n");
  }
  return { fingerprint, keyId, raw, pubFile, pubkeyText, privateKey, publicKey };
}

export function signFixture({ keyPair, data, trustedComment = "timestamp:fixture" }) {
  const prehash = createHash("blake2b512").update(data).digest();
  const signature = sign(null, prehash, keyPair.privateKey);
  const primary = Buffer.concat([Buffer.from("ED", "latin1"), keyPair.keyId, signature]);
  const trustedLine = `trusted comment: ${trustedComment}`;
  // minisign signs `signature || trusted_comment_body` with Ed25519 and stores
  // the raw 64-byte result (no algorithm byte, no key id).
  const global = sign(null, Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]), keyPair.privateKey);
  const sigFile = [
    "untrusted comment: signature from minisign secret key",
    primary.toString("base64"),
    trustedLine,
    global.toString("base64"),
    "",
  ].join("\n");
  // Tauri's `.sig` artifact is base64 of that four-line file; latest.json copies
  // the artifact bytes verbatim.
  return Buffer.from(sigFile, "utf8").toString("base64");
}

export function writeFixtureManifest({
  path,
  version,
  signature,
  installerName,
  baseUrl = "https://example.invalid/releases/download/v0.0.1",
}) {
  const target = { signature, url: `${baseUrl}/${installerName}` };
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version,
        notes: "Fixture release notes",
        pub_date: "2026-12-10T00:00:00Z",
        platforms: { "windows-x86_64": target, "windows-x86_64-nsis": target },
      },
      null,
      2,
    )}\n`,
  );
}
