// Resolves the updater signing material that a release build needs.
//
// Precedence (first hit wins, and nothing is ever printed):
//   1. Explicit environment variables. A CI job or a deliberately chosen key
//      must never be mixed with the machine's own key pair.
//   2. A local signing configuration file (`release.json`, schemaVersion 1).
//   3. The default local key layout `%USERPROFILE%\.tauri\maltese\` holding
//      `updater.key.pub`, `updater.key` and `password.txt`.
//
// Missing credentials fail closed with the list of sources that were searched:
// a release built without them ships an app whose updater rejects every update,
// which is exactly the 2.0.8–2.0.10 regression this module now guards.
//
// Only paths and byte counts belong in messages. Key and password content stays
// in process memory and is handed to the Tauri build through the environment.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const LOCAL_KEY_DIR_SEGMENTS = [".tauri", "maltese"];
export const LOCAL_KEY_FILES = {
  publicKey: "updater.key.pub",
  privateKey: "updater.key",
  password: "password.txt",
};

// A DPAPI blob is a hex-encoded blob starting with this provider header. The
// 64-character plain password used by the maltese key pair never matches it.
const DPAPI_BLOB_PREFIX = "01000000d08c9ddf";

export class SigningConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SigningConfigurationError";
  }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function readTextFile(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new SigningConfigurationError(`The local ${label} cannot be read: ${path}`);
  }
  return text.replace(/^\uFEFF/, "");
}

function looksLikeDpapiBlob(text) {
  return text.replace(/\s+/g, "").toLowerCase().startsWith(DPAPI_BLOB_PREFIX);
}

function decryptWindowsPassword(passwordFile) {
  if (process.platform !== "win32") {
    throw new SigningConfigurationError(
      "Local DPAPI signing credentials need Windows. Supply the three TAURI signing variables on other systems.",
    );
  }
  const command = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$secret = Get-Content -LiteralPath $env:FOCUSD_RELEASE_PASSWORD_FILE -Raw | ConvertTo-SecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  @{ password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } | ConvertTo-Json -Compress
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}`;
  const childEnv = { ...process.env, FOCUSD_RELEASE_PASSWORD_FILE: passwordFile };
  // PowerShell 7 module paths are incompatible with the Windows PowerShell 5 host.
  delete childEnv.PSModulePath;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    env: childEnv,
  });
  if (result.error || result.status !== 0) {
    throw new SigningConfigurationError(
      `Cannot unlock the local signing password at ${passwordFile}. Run as the Windows user who configured it, or supply the TAURI signing variables.`,
    );
  }
  // Never echo the child's stdout: a parse error message would quote its first
  // bytes, which may be key material.
  let password;
  try {
    ({ password } = JSON.parse(result.stdout.replace(/^\uFEFF/, "")));
  } catch {
    throw new SigningConfigurationError(
      `The local signing password at ${passwordFile} could not be decoded. Run as the Windows user who configured it, or supply the TAURI signing variables.`,
    );
  }
  if (typeof password !== "string") throw new SigningConfigurationError("Invalid local signing password response.");
  return password;
}

// `password.txt` in the default layout is a plain-text password; `*.dpapi`
// files are Windows DPAPI blobs that need `ConvertTo-SecureString`. Detect by
// content instead of file name so a renamed file still resolves correctly.
export function readSigningPassword(passwordPath, options = {}) {
  const raw = readTextFile(passwordPath, "signing password").trim();
  if (!raw) throw new SigningConfigurationError(`The local signing password file is empty: ${passwordPath}`);
  const decrypt = options.decryptPassword;
  if (decrypt) return decrypt(passwordPath);
  if (options.passwordFormat === "dpapi" || (!options.passwordFormat && looksLikeDpapiBlob(raw))) {
    return decryptWindowsPassword(passwordPath);
  }
  return raw;
}

function parseConfiguration(configPath) {
  const text = readTextFile(configPath, "signing configuration");
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new SigningConfigurationError(`The local signing configuration is not valid JSON: ${configPath}`);
  }
  if (config?.schemaVersion !== 1) {
    throw new SigningConfigurationError(`Unsupported local signing configuration version in ${configPath}.`);
  }
  for (const field of ["privateKeyPath", "publicKeyPath"]) {
    const value = config[field];
    if (typeof value !== "string" || !isAbsolute(value) || !existsSync(value)) {
      throw new SigningConfigurationError(`Missing or invalid ${field} in the local signing configuration ${configPath}.`);
    }
  }
  let passwordPath = null;
  if (config.passwordFile !== undefined) {
    if (typeof config.passwordFile !== "string" || !isAbsolute(config.passwordFile) || !existsSync(config.passwordFile)) {
      throw new SigningConfigurationError(`Missing or invalid passwordFile in the local signing configuration ${configPath}.`);
    }
    passwordPath = config.passwordFile;
  }
  return {
    source: configPath,
    publicKeyPath: config.publicKeyPath,
    privateKeyPath: config.privateKeyPath,
    passwordPath,
    passwordFormat: config.passwordFormat,
  };
}

function defaultKeyDir(env, options) {
  const configured = firstNonEmpty(options.keyDir, env.MALTESE_SIGNING_KEY_DIR);
  if (configured) return configured;
  return join(options.homeDir ?? homedir(), ...LOCAL_KEY_DIR_SEGMENTS);
}

// Locates the local key material without reading any secret into a message.
// Throws instead of returning silently: a release must not fall through to a
// build that embeds an empty public key.
export function resolveLocalSigning(env = process.env, options = {}) {
  const explicitConfig = firstNonEmpty(
    options.configPath,
    env.MALTESE_SIGNING_CONFIG,
    env.FOCUSD_SIGNING_CONFIG,
  );
  if (explicitConfig) {
    if (!existsSync(explicitConfig)) {
      throw new SigningConfigurationError(
        `The local signing configuration named by MALTESE_SIGNING_CONFIG / FOCUSD_SIGNING_CONFIG does not exist: ${explicitConfig}`,
      );
    }
    return parseConfiguration(explicitConfig);
  }

  const keyDir = defaultKeyDir(env, options);
  const releaseJson = join(keyDir, "release.json");
  if (existsSync(releaseJson)) return parseConfiguration(releaseJson);

  const publicKeyPath = join(keyDir, LOCAL_KEY_FILES.publicKey);
  const privateKeyPath = join(keyDir, LOCAL_KEY_FILES.privateKey);
  if (existsSync(publicKeyPath) && existsSync(privateKeyPath)) {
    const passwordPath = join(keyDir, LOCAL_KEY_FILES.password);
    return {
      source: keyDir,
      publicKeyPath,
      privateKeyPath,
      passwordPath: existsSync(passwordPath) ? passwordPath : null,
      passwordFormat: undefined,
    };
  }

  throw new SigningConfigurationError(
    [
      "No local updater signing credentials found.",
      "Searched:",
      `  environment: TAURI_UPDATER_PUBKEY / TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PASSWORD`,
      `  configuration: ${releaseJson}`,
      `  key pair: ${publicKeyPath} + ${privateKeyPath}`,
      "Supply the three TAURI signing variables, or restore the DC178057E83D11F9 key pair",
      "from the offline encrypted backup. Never regenerate it: a new key breaks every installed client.",
    ].join("\n"),
  );
}

// Public key only: verification gates need it without touching the private key
// or the password.
export function resolveUpdaterPublicKey(env = process.env, options = {}) {
  const explicit = env.TAURI_UPDATER_PUBKEY?.trim();
  if (explicit) return explicit;
  const local = resolveLocalSigning(env, options);
  const pubkey = readTextFile(local.publicKeyPath, "updater public key").trim();
  if (!pubkey) throw new SigningConfigurationError(`The local updater public key is empty: ${local.publicKeyPath}`);
  return pubkey;
}

export function loadSigningEnvironment(env = process.env, options = {}) {
  // CI or an explicitly selected key must never be mixed with the local key pair.
  if (env.TAURI_UPDATER_PUBKEY?.trim() || env.TAURI_SIGNING_PRIVATE_KEY?.trim()) return { ...env };

  const local = resolveLocalSigning(env, options);
  const pubkey = readTextFile(local.publicKeyPath, "updater public key").trim();
  if (!pubkey) throw new SigningConfigurationError(`The local updater public key is empty: ${local.publicKeyPath}`);
  // Tauri expects the key content in TAURI_SIGNING_PRIVATE_KEY; a path-only
  // variable is silently ignored and produces an unsigned build. Read the file
  // here so the content only ever lives in this process and its child env.
  const privateKey = readTextFile(local.privateKeyPath, "updater private key").trim();
  if (!privateKey) throw new SigningConfigurationError(`The local updater private key is empty: ${local.privateKeyPath}`);

  let password = env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  if (password === undefined) {
    password = local.passwordPath
      ? readSigningPassword(local.passwordPath, { ...options, passwordFormat: local.passwordFormat })
      : "";
  }
  return {
    ...env,
    TAURI_UPDATER_PUBKEY: pubkey,
    TAURI_SIGNING_PRIVATE_KEY: privateKey,
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
  };
}
