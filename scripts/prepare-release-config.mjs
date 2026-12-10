// Writes the release-only Tauri config overlay that turns on updater signing.
//
// The base src-tauri/tauri.conf.json keeps an empty `pubkey` placeholder and
// leaves updater artifacts off, so a normal `pnpm tauri build` works on any
// machine. The placeholder cannot be omitted: tauri-plugin-updater declares
// `pubkey` as a mandatory field, and a build without it aborts at startup with
// "missing field `pubkey`". Release builds pass this overlay with
// `tauri build --config <file>` to replace it with the real key.
//
// Usage:
//   node scripts/prepare-release-config.mjs            # write the overlay
//   node scripts/prepare-release-config.mjs --check    # validate an existing overlay
//
// Key resolution: TAURI_UPDATER_PUBKEY, otherwise the local key pair in
// %USERPROFILE%\.tauri\maltese\ (see scripts/release-signing.mjs). The overlay
// is always checked against the local `.pub` when one exists, so a build can
// never ship a public key that does not match the local signing chain.
//
// Optional:
//   TAURI_UPDATER_ENDPOINTS  comma or newline separated list, overrides the
//                            endpoints from tauri.conf.json (self-hosting, forks)
//   TAURI_UPDATER_INSECURE=1 (or --allow-insecure-transport) accepts http://
//                            endpoints and sets dangerousInsecureTransportProtocol.
//                            Local mock testing only; release builds must never
//                            carry it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolveUpdaterPublicKey } from "./release-signing.mjs";
import { decodePublicKey, DEFAULT_EXPECTED_FINGERPRINT } from "./verify-updater-signature.mjs";

const TARGET = "src-tauri/tauri.release.conf.json";
const CONFIG = "src-tauri/tauri.conf.json";

const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check");
const allowInsecure = argv.includes("--allow-insecure-transport") || process.env.TAURI_UPDATER_INSECURE === "1";
const fingerprintFlag = argv.indexOf("--fingerprint");
const fingerprintValue = fingerprintFlag >= 0 ? argv[fingerprintFlag + 1] : undefined;
// Release builds must stay on the current key chain; the flag exists so tests
// can exercise the script with a throwaway fixture key.
const expectedFingerprint = (
  fingerprintFlag >= 0 ? fingerprintValue ?? "" : DEFAULT_EXPECTED_FINGERPRINT
).toUpperCase();

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (fingerprintFlag >= 0 && (!fingerprintValue || fingerprintValue.startsWith("--"))) {
  fail("--fingerprint needs a 16-hex key id (e.g. DC178057E83D11F9).");
}

let pubkey = "";
try {
  pubkey = resolveUpdaterPublicKey(process.env).trim();
} catch (error) {
  fail(`${error.message}\nThe overlay would embed an empty pubkey, which disables every update.`);
}

let decoded;
try {
  decoded = decodePublicKey(pubkey, "updater public key");
} catch (error) {
  fail(`${error.message}\nRefusing to write a release overlay with an unusable public key.`);
}
if (decoded.fingerprint !== expectedFingerprint) {
  fail(
    `The updater public key fingerprint is ${decoded.fingerprint}, expected ${expectedFingerprint}.\n` +
      "Release builds must keep the current key chain; rotating the key breaks every installed client.",
  );
}

// The overlay must use the same key the local private key signs with. A
// mismatch would make every downloaded update fail verification.
try {
  const localPubkey = resolveUpdaterPublicKey({ ...process.env, TAURI_UPDATER_PUBKEY: "" }).trim();
  if (localPubkey && localPubkey !== pubkey) {
    fail(
      "TAURI_UPDATER_PUBKEY does not match the local updater.key.pub. " +
        "The build would embed a key that cannot verify the signed installer.",
    );
  }
} catch {
  // No local key pair on this machine: an explicit CI key is enough.
}

if (checkOnly) {
  if (!existsSync(TARGET)) fail(`Missing ${TARGET}; run prepare-release-config.mjs before the build.`);
  const overlay = JSON.parse(readFileSync(TARGET, "utf8"));
  const problems = [];
  if ((overlay.plugins?.updater?.pubkey ?? "").trim() !== pubkey) problems.push("pubkey does not match the resolved key");
  if (overlay.bundle?.createUpdaterArtifacts !== true) problems.push("bundle.createUpdaterArtifacts is not true");
  if (overlay.plugins?.updater?.dangerousInsecureTransportProtocol === true) {
    problems.push("dangerousInsecureTransportProtocol is enabled (test-only flag leaked into a release overlay)");
  }
  const endpoints = overlay.plugins?.updater?.endpoints;
  if (endpoints !== undefined) {
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      problems.push("endpoints must be a non-empty array");
    } else {
      for (const entry of endpoints) {
        let parsed;
        try {
          parsed = typeof entry === "string" ? new URL(entry) : null;
        } catch {
          parsed = null;
        }
        if (!parsed || parsed.protocol !== "https:") problems.push(`endpoint is not a valid https URL: ${entry}`);
      }
    }
  }
  const expectedVersion = process.env.TAURI_RELEASE_VERSION?.trim();
  if (overlay.version !== undefined && overlay.version !== expectedVersion) {
    problems.push(`overlay.version "${overlay.version}" is an unexpected test override (TAURI_RELEASE_VERSION is ${expectedVersion ?? "unset"})`);
  }
  if (problems.length) fail(`${TARGET} is not release-ready:\n  - ${problems.join("\n  - ")}`);
  console.log(`✓ ${TARGET} matches ${decoded.fingerprint} and enables updater artifacts.`);
  process.exit(0);
}

const overlay = {
  plugins: {
    updater: {
      pubkey,
    },
  },
  bundle: {
    createUpdaterArtifacts: true,
  },
};

const endpoints = (process.env.TAURI_UPDATER_ENDPOINTS ?? "")
  .split(/[\n,]/)
  .map((entry) => entry.trim())
  .filter(Boolean);

if (endpoints.length > 0) {
  // tauri-plugin-updater refuses to start on a non-https endpoint, so catch it
  // here instead of shipping a build that panics on launch.
  const insecure = endpoints.filter((entry) => {
    try {
      return new URL(entry).protocol !== "https:";
    } catch {
      return true;
    }
  });
  if (insecure.length > 0) {
    if (!allowInsecure) {
      fail(`Updater endpoints must use https:\n  ${insecure.join("\n  ")}\nLocal mock testing needs an explicit --allow-insecure-transport.`);
    }
    overlay.plugins.updater.dangerousInsecureTransportProtocol = true;
    console.warn("⚠ insecure updater transport enabled: test builds only, never publish this overlay");
  }
  overlay.plugins.updater.endpoints = endpoints;
}

const base = JSON.parse(readFileSync(CONFIG, "utf8"));
const version = process.env.TAURI_RELEASE_VERSION?.trim();
if (version) {
  overlay.version = version;
}

// Last line of defence: the release overlay always carries the real key, signs
// its artifacts, and never enables cleartext transport unless asked to.
if (overlay.plugins.updater.pubkey !== pubkey || overlay.bundle.createUpdaterArtifacts !== true) {
  fail("Refusing to write an incomplete release overlay.");
}
if (overlay.plugins.updater.dangerousInsecureTransportProtocol === true && !allowInsecure) {
  fail("Refusing to enable dangerousInsecureTransportProtocol without --allow-insecure-transport.");
}

writeFileSync(TARGET, `${JSON.stringify(overlay, null, 2)}\n`);
console.log(`Wrote ${TARGET} for v${version ?? base.version} with public key ${decoded.fingerprint}`);
if (!endpoints.length) {
  console.log("Endpoints: inherited from src-tauri/tauri.conf.json");
}
