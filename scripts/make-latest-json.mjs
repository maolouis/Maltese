// Builds the updater manifest that the app downloads from
// https://github.com/maolouis/Maltese/releases/latest/download/latest.json
//
// Usage: node scripts/make-latest-json.mjs [--notes-file docs/releases/vX.Y.Z.md]
//        [--base-url https://...] [--pubkey-file path] [--allow-missing-app-exe]
//
// The manifest is verified before the script reports success: the signature
// copied into latest.json must match the `.sig` byte for byte, both platform
// keys must point at an HTTPS installer, and (unless the app exe is skipped)
// the shipped exe must physically embed the public key. A manifest that fails
// any of these never reaches a Release.
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readAppVersion, resolveReleaseLayout } from "./release-layout.mjs";
import { verifyUpdaterArtifacts } from "./verify-updater-signature.mjs";

const REPO = "maolouis/Maltese";
const layout = resolveReleaseLayout();

const args = process.argv.slice(2);
const notesFlag = args.indexOf("--notes-file");
const baseFlag = args.indexOf("--base-url");
const pubkeyFlag = args.indexOf("--pubkey-file");
const fingerprintFlag = args.indexOf("--fingerprint");
const skipAppExe = args.includes("--allow-missing-app-exe");
// Only NSIS ships, so a stale `.msi` left in a reused CARGO_TARGET_DIR must never
// leak into latest.json as a URL that would 404.
const skipMsi = args.includes("--no-msi");

const version = readAppVersion(layout);
const baseUrl = baseFlag >= 0
  ? args[baseFlag + 1]?.replace(/\/$/, "")
  : `https://github.com/${REPO}/releases/download/v${version}`;
if (!baseUrl || !URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:") {
  console.error("--base-url requires a valid HTTPS URL.");
  process.exit(1);
}
const notesFile = notesFlag >= 0 ? args[notesFlag + 1] : join("docs", "releases", `v${version}.md`);

if (!existsSync(layout.nsisDir)) {
  console.error(`Missing ${layout.nsisDir}. Run "pnpm tauri build" first.`);
  process.exit(1);
}

const suffix = `_${version}_x64-setup.exe`;
const installer = readdirSync(layout.nsisDir).find((name) => name.endsWith(suffix));

if (!installer) {
  console.error(`Missing NSIS installer ending with ${suffix} in ${layout.nsisDir}.`);
  process.exit(1);
}

const signaturePath = join(layout.nsisDir, `${installer}.sig`);
if (!existsSync(signaturePath)) {
  console.error(`Missing ${signaturePath}. Build with TAURI_SIGNING_PRIVATE_KEY set so updater artifacts are signed.`);
  process.exit(1);
}

const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, "utf8").trim() : "";
// GitHub rewrites non-ASCII release asset names (the Chinese product name became
// "Maltese._..." during upload), so every release uses a stable ASCII asset name.
// Stage a copy under that name; content and signature are unchanged.
const assetBase = `Maltese-${version}-x64`;
const nsisAsset = `${assetBase}-setup.exe`;
const stagedInstaller = join(layout.nsisDir, nsisAsset);
const stagedSignature = `${stagedInstaller}.sig`;
copyFileSync(join(layout.nsisDir, installer), stagedInstaller);
copyFileSync(signaturePath, stagedSignature);
const nsisTarget = {
  signature: readFileSync(stagedSignature, "utf8").trim(),
  url: `${baseUrl}/${nsisAsset}`,
};

const platforms = {
  "windows-x86_64": nsisTarget,
  "windows-x86_64-nsis": nsisTarget,
};

// MSI 是可选的：只出 NSIS 时 Tauri 在 Windows 上仍然可以正常更新。
// --no-msi 明确表示本次不发布 MSI（release.mjs 只打包 NSIS 时必传）。
const msi = skipMsi
  ? null
  : existsSync(layout.msiDir) && readdirSync(layout.msiDir).find((name) => name.endsWith(`_${version}_x64_en-US.msi`));
const msiSignaturePath = msi && join(layout.msiDir, `${msi}.sig`);
if (msi) {
  if (!msiSignaturePath || !existsSync(msiSignaturePath)) {
    console.error(`Missing signed MSI: ${msiSignaturePath}. An MSI present in the bundle must be signed; remove it or sign it before generating latest.json.`);
    process.exit(1);
  }
  const msiAsset = `${assetBase}.msi`;
  const stagedMsi = join(layout.msiDir, msiAsset);
  const stagedMsiSignature = `${stagedMsi}.sig`;
  copyFileSync(join(layout.msiDir, msi), stagedMsi);
  copyFileSync(msiSignaturePath, stagedMsiSignature);
  platforms["windows-x86_64-msi"] = {
    signature: readFileSync(stagedMsiSignature, "utf8").trim(),
    url: `${baseUrl}/${msiAsset}`,
  };
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  platforms,
};

const target = join(layout.nsisDir, "latest.json");
// Verify a candidate first: a manifest that fails the gate must never be left
// behind for the upload step to pick up.
const candidate = `${target}.tmp`;
writeFileSync(candidate, `${JSON.stringify(manifest, null, 2)}\n`);

try {
  // The gate runs on the staged copies, which are exactly what gets uploaded.
  const report = verifyUpdaterArtifacts({
    layout,
    version,
    installerPath: stagedInstaller,
    signaturePath: stagedSignature,
    installerName: nsisAsset,
    manifestPath: candidate,
    requireManifest: true,
    appExe: skipAppExe ? null : layout.appExe,
    pubkeyText: pubkeyFlag >= 0 ? readFileSync(args[pubkeyFlag + 1], "utf8") : undefined,
    expectedFingerprint: fingerprintFlag >= 0 ? args[fingerprintFlag + 1] : undefined,
  });
  console.log(`[verify-updater] ${report.checks.length} checks passed (key ${report.publicKey.fingerprint})`);
} catch (error) {
  rmSync(candidate, { force: true });
  console.error(`[verify-updater] FAIL: ${error.message}`);
  console.error("Refusing to keep an unusable latest.json; fix the build before publishing.");
  process.exit(1);
}

renameSync(candidate, target);

console.log(`Wrote ${target}`);
console.log(`Upload these release assets:`);
console.log(`  ${stagedInstaller}`);
console.log(`  ${stagedSignature}`);
console.log(`  ${target}`);
