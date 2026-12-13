#!/usr/bin/env node
// Hard gate for the updater chain: public key identity, embedded key in the
// shipped exe, minisign signature of the installer, and latest.json structure.
//
// Zero external dependencies: minisign is Ed25519 over a BLAKE2b-512 prehash,
// both available in node:crypto. This is the same construction Tauri's
// `tauri-plugin-updater` uses, so a signature that passes here passes in the app.
//
// Usage (defaults follow CARGO_TARGET_DIR, then src-tauri/target):
//   node scripts/verify-updater-signature.mjs
//   node scripts/verify-updater-signature.mjs --require-manifest
//   node scripts/verify-updater-signature.mjs \
//     --installer release/v2.0.7/Maltese-2.0.7-x64-setup.exe \
//     --sig       release/v2.0.7/Maltese-2.0.7-x64-setup.exe.sig \
//     --pubkey-file release/v2.0.7/updater.key.pub --no-app-exe
//
// Exit code 1 means the release must stop: a missing/empty public key, a
// missing `.sig`, a wrong signature, or a manifest that does not match.
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveReleaseLayout, readAppVersion } from "./release-layout.mjs";
import { resolveUpdaterPublicKey } from "./release-signing.mjs";

export const DEFAULT_EXPECTED_FINGERPRINT = "DC178057E83D11F9";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export class UpdaterVerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpdaterVerificationError";
  }
}

function ed25519KeyObject(rawKey) {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: "der",
    type: "spki",
  });
}

// Tauri stores the *whole* minisign public key file, base64 encoded, in
// `plugins.updater.pubkey`. Accept both that form and the raw two-line file.
export function decodePublicKey(text, source = "updater public key") {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    throw new UpdaterVerificationError(
      `The ${source} is empty. A build without a real public key disables every update (2.0.8–2.0.10 regression).`,
    );
  }

  let fileText = trimmed;
  if (!/^untrusted comment:/i.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (!decoded.length) throw new UpdaterVerificationError(`The ${source} is not valid base64.`);
    fileText = decoded.toString("utf8");
    if (!/^untrusted comment:/i.test(fileText)) {
      throw new UpdaterVerificationError(`The ${source} is not a minisign public key.`);
    }
  }

  const lines = fileText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const comment = lines[0] ?? "";
  const commentMatch = /^untrusted comment: minisign public key: ([0-9A-Fa-f]{16})$/.exec(comment);
  if (!commentMatch) throw new UpdaterVerificationError(`Unexpected ${source} comment header: ${comment}`);

  const payload = Buffer.from(lines[1] ?? "", "base64");
  if (payload.length !== 42) {
    throw new UpdaterVerificationError(`The ${source} payload must be 42 bytes, got ${payload.length}.`);
  }
  const algorithm = payload.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed") {
    throw new UpdaterVerificationError(`Unsupported ${source} algorithm "${algorithm}" (expected Ed25519).`);
  }
  const keyId = payload.subarray(2, 10);
  const rawKey = payload.subarray(10, 42);
  // minisign prints the 8 key-id bytes most-significant last.
  const fingerprint = Buffer.from(keyId).reverse().toString("hex").toUpperCase();
  if (fingerprint !== commentMatch[1].toUpperCase()) {
    throw new UpdaterVerificationError(
      `The ${source} comment names ${commentMatch[1]} but the key id is ${fingerprint}.`,
    );
  }
  return {
    pubkeyText: trimmed,
    fingerprint,
    keyId,
    algorithm,
    rawKey,
    keyObject: ed25519KeyObject(rawKey),
  };
}

export function decodeSignature(text, source = "signature") {
  let fileText = (text ?? "").trim();
  // Tauri's `.sig` artifact is the base64 of the four-line minisign signature
  // file, so accept both that transport form and the raw file.
  if (fileText && !/^untrusted comment:/i.test(fileText)) {
    const decoded = Buffer.from(fileText, "base64").toString("utf8");
    if (!/^untrusted comment:/i.test(decoded)) {
      throw new UpdaterVerificationError(`The ${source} is not a minisign signature.`);
    }
    fileText = decoded;
  }
  const lines = fileText.split(/\r?\n/).map((line) => line.trimEnd());
  const nonEmpty = lines.filter((line) => line.trim());
  if (nonEmpty.length < 2) throw new UpdaterVerificationError(`The ${source} is empty or incomplete.`);
  if (!/^untrusted comment:/i.test(nonEmpty[0])) {
    throw new UpdaterVerificationError(`Unexpected ${source} comment header: ${nonEmpty[0]}`);
  }

  const primary = Buffer.from(nonEmpty[1].trim(), "base64");
  if (primary.length !== 74) {
    throw new UpdaterVerificationError(`The ${source} payload must be 74 bytes, got ${primary.length}.`);
  }
  const algorithm = primary.subarray(0, 2).toString("latin1");
  if (algorithm !== "ED" && algorithm !== "Ed") {
    throw new UpdaterVerificationError(`Unsupported ${source} algorithm "${algorithm}".`);
  }
  const keyId = primary.subarray(2, 10);
  const signature = primary.subarray(10, 74);

  // minisign's signature file always carries a trusted comment plus a global
  // signature over `signature || trusted_comment_body`. tauri-plugin-updater
  // (minisign-verify 0.2.5) rejects a file where that global signature does
  // not verify, so a gate that skips it would pass files the client refuses.
  const trustedLine = nonEmpty[2];
  if (!trustedLine || !trustedLine.startsWith("trusted comment: ")) {
    throw new UpdaterVerificationError(
      `The ${source} has no "trusted comment:" line; minisign files always carry one and the updater verifies it.`,
    );
  }
  const globalLine = nonEmpty[3];
  if (!globalLine) {
    throw new UpdaterVerificationError(`The ${source} has no global signature line; the updater would reject it.`);
  }
  const global = Buffer.from(globalLine.trim(), "base64");
  if (global.length !== 64) {
    throw new UpdaterVerificationError(
      `The ${source} global signature must be 64 bytes, got ${global.length}.`,
    );
  }

  return {
    algorithm,
    keyId,
    keyIdHex: Buffer.from(keyId).reverse().toString("hex").toUpperCase(),
    signature,
    trustedCommentLine: trustedLine,
    trustedCommentBody: trustedLine.slice("trusted comment: ".length),
    globalSignature: global,
  };
}

// Verify a signature over an already-read buffer. `prehashed` mirrors the
// algorithm byte: "ED" signs the BLAKE2b-512 digest, "Ed" signs the raw bytes.
export function verifyBufferSignature(data, signature, publicKey) {
  const message = signature.algorithm === "ED"
    ? createHash("blake2b512").update(data).digest()
    : data;
  try {
    return verifySignature(null, message, publicKey.keyObject, signature.signature);
  } catch {
    return false;
  }
}

function tamperOneByte(data) {
  const copy = Buffer.from(data);
  const index = Math.floor(copy.length / 2);
  copy[index] ^= 0x01;
  return copy;
}

// 1) the `.sig` exists and matches the installer, 2) a one-byte change does not.
export function verifyInstallerSignature({ installerPath, signaturePath, publicKey, tamperCheck = true }) {
  if (!existsSync(installerPath)) {
    throw new UpdaterVerificationError(`Missing installer: ${installerPath}`);
  }
  if (!existsSync(signaturePath)) {
    throw new UpdaterVerificationError(
      `Missing updater signature ${signaturePath}. Build with TAURI_SIGNING_PRIVATE_KEY so createUpdaterArtifacts signs the installer.`,
    );
  }
  const data = readFileSync(installerPath);
  if (!data.length) throw new UpdaterVerificationError(`The installer is empty: ${installerPath}`);

  const signatureText = readFileSync(signaturePath, "utf8");
  const signature = decodeSignature(signatureText, signaturePath);
  const pubkeyKeyId = publicKey.keyId.toString("hex");
  const sigKeyId = Buffer.from(signature.keyId).toString("hex");
  if (pubkeyKeyId !== sigKeyId) {
    throw new UpdaterVerificationError(
      `The signature was made by key id ${signature.keyIdHex}, but the public key is ${publicKey.fingerprint}. The build embedded a different key than the one that signed.`,
    );
  }
  if (!verifyBufferSignature(data, signature, publicKey)) {
    throw new UpdaterVerificationError(
      `The signature in ${signaturePath} does not verify against the public key ${publicKey.fingerprint}.`,
    );
  }
  let tamperResult = null;
  if (tamperCheck) {
    tamperResult = verifyBufferSignature(tamperOneByte(data), signature, publicKey);
    if (tamperResult) {
      throw new UpdaterVerificationError("A one-byte tampered installer still verified; the signature check is not real.");
    }
  }

  let trustedCommentValid = null;
  if (signature.trustedCommentBody !== undefined && signature.globalSignature) {
    const globalPayload = Buffer.concat([
      signature.signature,
      Buffer.from(signature.trustedCommentBody, "utf8"),
    ]);
    try {
      trustedCommentValid = verifySignature(null, globalPayload, publicKey.keyObject, signature.globalSignature);
    } catch {
      trustedCommentValid = false;
    }
    if (!trustedCommentValid) {
      throw new UpdaterVerificationError(
        `The trusted comment in ${signaturePath} is not covered by a valid global signature. ` +
          "tauri-plugin-updater verifies it and would reject this file.",
      );
    }
  } else {
    throw new UpdaterVerificationError(
      `${signaturePath} has no trusted comment / global signature; minisign files always carry both.`,
    );
  }
  return {
    signaturePath,
    signatureText,
    signatureBytes: statSync(signaturePath).size,
    installerBytes: data.length,
    keyIdHex: signature.keyIdHex,
    algorithm: signature.algorithm,
    tampered: tamperResult,
    trustedCommentValid,
  };
}

// The app exe must physically contain the public key: an empty `pubkey` in
// tauri.conf.json produces a binary with no key and a disabled updater, which
// no manifest-side check can catch.
export function findEmbeddedPublicKey(exePath, publicKeyText) {
  if (!existsSync(exePath)) {
    throw new UpdaterVerificationError(`Missing application exe: ${exePath}`);
  }
  const needle = Buffer.from(publicKeyText.trim(), "utf8");
  if (needle.length < 64) {
    throw new UpdaterVerificationError("The public key is too short to be a real minisign key; refusing to treat a placeholder as embedded.");
  }
  const data = readFileSync(exePath);
  const offsets = [];
  let from = 0;
  for (;;) {
    const hit = data.indexOf(needle, from);
    if (hit < 0) break;
    offsets.push(hit);
    from = hit + 1;
  }
  return { exePath, exeBytes: data.length, offsets };
}

export function verifyManifest({
  manifestPath,
  version,
  signatureText,
  installerName,
  installerNames,
  publicKey = null,
  requireManifest = true,
  allowedPlatforms = ["windows-x86_64", "windows-x86_64-nsis"],
}) {
  const acceptedNames = (installerNames ?? (installerName ? [installerName] : [])).filter(Boolean);
  if (!existsSync(manifestPath)) {
    if (!requireManifest) return { skipped: true, problems: [], manifest: null };
    throw new UpdaterVerificationError(`Missing ${manifestPath}; the updater would keep a 404 endpoint.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new UpdaterVerificationError(`${manifestPath} is not valid JSON.`);
  }
  const problems = [];
  if (version && manifest.version !== version) {
    problems.push(`latest.json version is "${manifest.version}", expected "${version}".`);
  }
  if (Number.isNaN(Date.parse(manifest.pub_date ?? ""))) {
    problems.push(`latest.json pub_date is missing or not an ISO timestamp: "${manifest.pub_date}".`);
  }
  const expectedSignature = signatureText.trim();
  if (!expectedSignature) problems.push("The .sig content is empty; latest.json cannot carry a signature.");

  const platforms = manifest.platforms ?? {};
  for (const key of allowedPlatforms) {
    const entry = platforms[key];
    if (!entry) {
      problems.push(`latest.json is missing platforms["${key}"]; that install format cannot update.`);
      continue;
    }
    if (typeof entry.signature !== "string" || entry.signature.trim() !== expectedSignature) {
      problems.push(`platforms["${key}"].signature does not match the .sig file byte for byte.`);
    }
    const url = entry.url;
    if (typeof url !== "string" || !url.trim()) {
      problems.push(`platforms["${key}"].url is empty.`);
      continue;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      problems.push(`platforms["${key}"].url is not a URL: ${url}`);
      continue;
    }
    if (parsed.protocol !== "https:") problems.push(`platforms["${key}"].url must use HTTPS: ${url}`);
    const fileName = decodeURIComponent(basename(parsed.pathname));
    if (acceptedNames.length && !acceptedNames.includes(fileName)) {
      problems.push(
        `platforms["${key}"].url points at "${fileName}", expected ${acceptedNames.map((name) => `"${name}"`).join(" or ")}.`,
      );
    }
    if (!/\.(exe|msi)$/i.test(fileName)) problems.push(`platforms["${key}"].url has no installer extension: ${url}`);
  }
  for (const key of Object.keys(platforms)) {
    if (allowedPlatforms.includes(key)) continue;
    // Optional formats (for example the MSI) keep their own signature. It must
    // still be a real minisign signature from the same key chain.
    const entry = platforms[key];
    if (typeof entry?.signature !== "string" || !entry.signature.trim()) {
      problems.push(`platforms["${key}"].signature is empty.`);
      continue;
    }
    try {
      const extra = decodeSignature(entry.signature, `platforms["${key}"].signature`);
      if (publicKey && Buffer.from(extra.keyId).toString("hex") !== publicKey.keyId.toString("hex")) {
        problems.push(`platforms["${key}"].signature was made by ${extra.keyIdHex}, not ${publicKey.fingerprint}.`);
      }
    } catch (error) {
      problems.push(`platforms["${key}"].signature is malformed: ${error.message}`);
    }
    const extraUrl = entry.url;
    try {
      const parsedExtra = new URL(extraUrl);
      if (parsedExtra.protocol !== "https:") problems.push(`platforms["${key}"].url must use HTTPS: ${extraUrl}`);
      if (!/\.(exe|msi)$/i.test(basename(parsedExtra.pathname))) {
        problems.push(`platforms["${key}"].url has no installer extension: ${extraUrl}`);
      }
    } catch {
      problems.push(`platforms["${key}"].url is not a URL: ${extraUrl}`);
    }
  }
  if (problems.length) {
    throw new UpdaterVerificationError(`latest.json is inconsistent:\n  - ${problems.join("\n  - ")}`);
  }
  return { skipped: false, problems, manifest };
}

// NSIS writes `Maltese_<ver>_x64-setup.exe`; every release also stages an
// ASCII copy `Maltese-<ver>-x64-setup.exe`. Both names are the same artifact,
// so the manifest may point at either one.
export function installerNameVariants(name) {
  const raw = /^Maltese_(.+)_x64-setup\.exe$/.exec(name);
  if (raw) return [name, `Maltese-${raw[1]}-x64-setup.exe`];
  const ascii = /^Maltese-(.+)-x64-setup\.exe$/.exec(name);
  if (ascii) return [name, `Maltese_${ascii[1]}_x64-setup.exe`];
  return [name];
}

// Everything the release pipeline needs in one call. Each check is recorded so
// the caller can print a redacted report; any problem throws.
export function verifyUpdaterArtifacts(options = {}) {
  const layout = options.layout ?? resolveReleaseLayout();
  const version = options.version ?? readAppVersion(layout);
  const pubkeyText = (options.pubkeyText ?? resolveUpdaterPublicKey(options.env ?? process.env, {
    keyDir: options.keyDir,
    configPath: options.configPath,
  })).trim();

  const publicKey = decodePublicKey(pubkeyText, options.pubkeySource ?? "updater public key");
  const expectedFingerprint = (options.expectedFingerprint ?? DEFAULT_EXPECTED_FINGERPRINT).toUpperCase();
  if (publicKey.fingerprint !== expectedFingerprint) {
    throw new UpdaterVerificationError(
      `Public key fingerprint is ${publicKey.fingerprint}, expected ${expectedFingerprint}. Refusing to sign a release with a different key chain.`,
    );
  }
  const checks = [`public key ${publicKey.fingerprint} (Ed25519, 32-byte key, comment header consistent)`];

  const installerPath = options.installerPath ?? findInstaller(layout, version);
  const signaturePath = options.signaturePath ?? `${installerPath}.sig`;
  const installer = verifyInstallerSignature({
    installerPath,
    signaturePath,
    publicKey,
    tamperCheck: options.tamperCheck !== false,
  });
  const signatureText = installer.signatureText;
  checks.push(
    `signature ${basename(signaturePath)}: verify=true, tamper=${installer.tampered === false ? "false" : "checked"}, trusted comment covered`,
  );

  let appExe = null;
  if (options.appExe !== null) {
    const appExePath = options.appExe ?? layout.appExe;
    const embedded = findEmbeddedPublicKey(appExePath, publicKey.pubkeyText);
    if (!embedded.offsets.length) {
      throw new UpdaterVerificationError(
        `${appExePath} does not contain the public key ${publicKey.fingerprint}. The build did not inject plugins.updater.pubkey (empty pubkey = disabled updater).`,
      );
    }
    appExe = embedded;
    checks.push(`${basename(appExePath)} embeds the public key (${embedded.offsets.length} match, first at ${embedded.offsets[0]})`);
  }

  const manifest = options.manifestPath === null
    ? { skipped: true, problems: [], manifest: null }
    : verifyManifest({
        manifestPath: options.manifestPath ?? join(layout.nsisDir, "latest.json"),
        version,
        signatureText,
        installerName: options.installerName ?? basename(installerPath),
        installerNames: options.installerName
          ? [options.installerName]
          : installerNameVariants(basename(installerPath)),
        publicKey,
        requireManifest: options.requireManifest === true,
      });
  checks.push(
    manifest.skipped
      ? "latest.json not generated yet (pre-manifest gate)"
      : `latest.json v${manifest.manifest.version}: windows-x86_64 + windows-x86_64-nsis signatures match the .sig`,
  );

  return { publicKey, installer, appExe, manifest: manifest.manifest, checks };
}

function findInstaller(layout, version) {
  const suffix = `_${version}_x64-setup.exe`;
  const asciiName = `Maltese-${version}-x64-setup.exe`;
  // Prefer the raw NSIS output over the staged ASCII copy: a leftover copy from
  // an earlier build must never stand in for the installer just built.
  const candidates = [join(layout.nsisDir, `Maltese${suffix}`), join(layout.nsisDir, asciiName)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (existsSync(layout.nsisDir)) {
    const match = readdirSync(layout.nsisDir).find((name) => name.endsWith(suffix) || name === asciiName);
    if (match) return join(layout.nsisDir, match);
  }
  throw new UpdaterVerificationError(
    `No NSIS installer for ${version} in ${layout.nsisDir}. Run the signed build first (tauri build --config src-tauri/tauri.release.conf.json).`,
  );
}

function parseArgs(argv) {
  const options = { requireManifest: false, tamperCheck: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new UpdaterVerificationError(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--installer": options.installerPath = value(); break;
      case "--sig": options.signaturePath = value(); break;
      case "--app-exe": options.appExe = value(); break;
      case "--no-app-exe": options.appExe = null; break;
      case "--latest-json": options.manifestPath = value(); break;
      case "--no-manifest": options.manifestPath = null; break;
      case "--version": options.version = value(); break;
      case "--pubkey-file": options.pubkeyText = readFileSync(value(), "utf8"); break;
      case "--fingerprint": options.expectedFingerprint = value(); break;
      case "--key-dir": options.keyDir = value(); break;
      case "--require-manifest": options.requireManifest = true; break;
      case "--no-tamper": options.tamperCheck = false; break;
      case "--help":
        console.log(
          "Usage: node scripts/verify-updater-signature.mjs [--installer <path>] [--sig <path>]\n" +
            "  [--app-exe <path> | --no-app-exe] [--latest-json <path>] [--require-manifest]\n" +
            "  [--pubkey-file <path>] [--fingerprint <HEX>] [--key-dir <dir>] [--version <x.y.z>]",
        );
        process.exit(0);
        break;
      default:
        throw new UpdaterVerificationError(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    const report = verifyUpdaterArtifacts(options);
    console.log("[verify-updater] updater chain verified:");
    for (const check of report.checks) console.log(`  ✓ ${check}`);
    console.log("[verify-updater] PASS");
  } catch (error) {
    console.error(`[verify-updater] FAIL: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
