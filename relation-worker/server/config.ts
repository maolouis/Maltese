/**
 * Node 服务端配置（T-31 / S2）。
 *
 * 只从环境变量读取；任何校验失败都在启动阶段抛 ConfigError，绝不带着
 * 半截配置监听端口。这里不读密钥文件、不打印 BOOTSTRAP_INVITE_CODE。
 *
 * 默认值与 docs/research-t31-tencent-server.md §2.4 对齐：
 *   HOST=0.0.0.0 / PORT=8787 / DB_PATH=./data/relation.sqlite /
 *   MIGRATIONS_DIR=<package>/migrations / ENVIRONMENT=production
 *
 * MAX_BODY_BYTES 硬上限是契约的 16KB（LIMITS.requestBytes），环境变量只能调小，
 * 不能放宽；业务层 readJsonBody 仍会独立再校验一次。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { LIMITS } from "../src/contracts.ts";
import type { LogLevel } from "./logger.ts";

/** relation-worker 目录（server/ 的上一级）；默认迁移目录从这里解析。 */
export const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  migrationsDir: string;
  environment: string;
  /** 只允许 8 位数字；未设置时为 undefined。 */
  bootstrapInviteCode?: string;
  maxAccounts?: number;
  pairingEnabled?: boolean;
  pairingHmacSecret?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  reportAdminToken?: string;
  accountV2Enabled?: boolean;
  /** 公网免邀请密码注册开关（默认 false；仅内测受控开放时设 1）。 */
  accountV2RegisterEnabled: boolean;
  /** 双向同步接口开关（默认 true）。 */
  syncEnabled: boolean;
  /** 路线 A 纯内存聊天中继开关（默认 true）。 */
  chatRelayEnabled: boolean;
  /** ["*"] 表示反射为 CORS `*`；否则只允许列出的 origin。 */
  allowedOrigins: string[];
  /** 只有挂在可信反代后才允许解析 X-Forwarded-For。 */
  trustProxy: boolean;
  /** 桥接层请求体硬上限，1KB–16KB。 */
  maxBodyBytes: number;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ConfigError";
    this.field = field;
  }
}

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;
const ORIGIN_PATTERN = /^https?:\/\/[^\s/]+(:[0-9]+)?$/;
const BOOTSTRAP_PATTERN = /^\d{8}$/;

type EnvLike = Record<string, string | undefined>;

function rawValue(env: EnvLike, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIntField(env: EnvLike, key: string, fallback: number): number {
  const raw = rawValue(env, key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(key, `必须是十进制整数，收到 ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new ConfigError(key, `超出安全整数范围：${raw}`);
  return value;
}

function parseBooleanField(env: EnvLike, key: string, fallback: boolean): boolean {
  const raw = rawValue(env, key);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new ConfigError(key, `只接受 0/1/true/false，收到 ${raw}`);
}

function parseOrigins(env: EnvLike): string[] {
  const raw = rawValue(env, "ALLOWED_ORIGINS");
  if (raw === undefined || raw === "*") return ["*"];
  const origins = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (origins.length === 0) throw new ConfigError("ALLOWED_ORIGINS", "列表为空");
  if (origins.length > 20) throw new ConfigError("ALLOWED_ORIGINS", "最多 20 个 origin");
  for (const origin of origins) {
    if (origin === "*") throw new ConfigError("ALLOWED_ORIGINS", "`*` 只能单独使用");
    if (!ORIGIN_PATTERN.test(origin)) {
      throw new ConfigError("ALLOWED_ORIGINS", `不是合法的 http(s) origin：${origin}`);
    }
  }
  return origins;
}

function resolvePath(raw: string, base: string): string {
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw);
}

export interface LoadConfigOptions {
  /** 默认 process.cwd()；测试可注入。 */
  cwd?: string;
  /** 默认 PACKAGE_ROOT；测试可注入。 */
  packageRoot?: string;
}

export function loadConfig(
  env: EnvLike = process.env,
  options: LoadConfigOptions = {},
): ServerConfig {
  const cwd = options.cwd ?? process.cwd();
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;

  const host = rawValue(env, "HOST") ?? "127.0.0.1";
  if (!/^[A-Za-z0-9.:_-]{1,64}$/.test(host)) {
    throw new ConfigError("HOST", `监听地址格式不合法：${host}`);
  }

  const port = parseIntField(env, "PORT", 8787);
  if (port < 0 || port > 65_535) {
    throw new ConfigError("PORT", `必须在 0–65535 之间（0 仅用于测试临时端口），收到 ${port}`);
  }

  const rawDbPath = rawValue(env, "DB_PATH") ?? "data/relation.sqlite";
  if (rawDbPath.includes("\u0000")) throw new ConfigError("DB_PATH", "不能包含 NUL 字符");
  const dbPath = resolvePath(rawDbPath, cwd);

  const rawMigrations = rawValue(env, "MIGRATIONS_DIR");
  // 默认迁移目录相对包根，不依赖当前工作目录：从任意位置启动都能找到 0001_init.sql。
  const migrationsDir =
    rawMigrations === undefined
      ? path.join(packageRoot, "migrations")
      : resolvePath(rawMigrations, cwd);

  const environment = rawValue(env, "ENVIRONMENT") ?? "production";
  if (!ENVIRONMENT_PATTERN.test(environment)) {
    throw new ConfigError("ENVIRONMENT", `只允许字母/数字/._-，最长 32：${environment}`);
  }

  const trustProxy = parseBooleanField(env, "TRUST_PROXY", false);
  if (trustProxy && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new ConfigError("TRUST_PROXY", "requires a loopback-only listener behind a trusted proxy");
  }
  const pairingEnabled = parseBooleanField(env, "PAIRING_ENABLED", false);
  const pairingHmacSecret = rawValue(env, "PAIRING_HMAC_SECRET");
  if (pairingEnabled && (!pairingHmacSecret || new TextEncoder().encode(pairingHmacSecret).byteLength < 32)) {
    throw new ConfigError("PAIRING_HMAC_SECRET", "must contain at least 32 UTF-8 bytes when pairing is enabled");
  }
  const tlsCertPath = rawValue(env, "TLS_CERT_PATH");
  const tlsKeyPath = rawValue(env, "TLS_KEY_PATH");
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) throw new ConfigError("TLS_CERT_PATH", "TLS certificate and key must be configured together");
  if (!tlsCertPath && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new ConfigError("HOST", "plaintext HTTP requires a loopback-only listener");
  }
  const reportAdminToken = rawValue(env, "REPORT_ADMIN_TOKEN");
  if (reportAdminToken && !/^[a-f0-9]{64}$/.test(reportAdminToken)) throw new ConfigError("REPORT_ADMIN_TOKEN", "must be a 32-byte lowercase hex token");
  const accountV2Enabled = parseBooleanField(env, "ACCOUNT_V2_ENABLED", false);
  const accountV2RegisterEnabled = parseBooleanField(env, "ACCOUNT_V2_REGISTER_ENABLED", false);
  const syncEnabled = parseBooleanField(env, "SYNC_ENABLED", true);
  const chatRelayEnabled = parseBooleanField(env, "CHAT_RELAY_ENABLED", true);

  const bootstrapRaw = rawValue(env, "BOOTSTRAP_INVITE_CODE");
  if (bootstrapRaw !== undefined && !BOOTSTRAP_PATTERN.test(bootstrapRaw)) {
    throw new ConfigError("BOOTSTRAP_INVITE_CODE", "必须是 8 位数字；首账号注册后请从 env 删除");
  }

  const maxBodyBytes = parseIntField(env, "MAX_BODY_BYTES", LIMITS.requestBytes);
  if (maxBodyBytes < 1024 || maxBodyBytes > LIMITS.requestBytes) {
    throw new ConfigError(
      "MAX_BODY_BYTES",
      `必须在 1024–${LIMITS.requestBytes}（契约 16KB 硬上限，只能调小）之间，收到 ${maxBodyBytes}`,
    );
  }

  const maxAccounts = parseIntField(env, "MAX_ACCOUNTS", 0);
  if (maxAccounts < 0 || maxAccounts > 1_000_000) {
    throw new ConfigError("MAX_ACCOUNTS", "must be between 0 and 1000000");
  }

  const logLevelRaw = (rawValue(env, "LOG_LEVEL") ?? "info").toLowerCase();
  if (!LOG_LEVELS.includes(logLevelRaw as LogLevel)) {
    throw new ConfigError("LOG_LEVEL", `只接受 ${LOG_LEVELS.join(" / ")}，收到 ${logLevelRaw}`);
  }

  return {
    host,
    port,
    dbPath,
    migrationsDir,
    environment,
    bootstrapInviteCode: bootstrapRaw,
    maxAccounts,
    pairingEnabled,
    pairingHmacSecret,
    tlsCertPath: tlsCertPath ? resolvePath(tlsCertPath, cwd) : undefined,
    tlsKeyPath: tlsKeyPath ? resolvePath(tlsKeyPath, cwd) : undefined,
    reportAdminToken,
    accountV2Enabled,
    accountV2RegisterEnabled,
    syncEnabled,
    chatRelayEnabled,
    allowedOrigins: parseOrigins(env),
    trustProxy,
    maxBodyBytes,
    logLevel: logLevelRaw as LogLevel,
  };
}

/** 启动日志用；bootstrap 只暴露布尔值，永远不带明文。 */
export function describeConfig(config: ServerConfig): Record<string, unknown> {
  return {
    host: config.host,
    port: config.port,
    db_path: config.dbPath,
    migrations_dir: config.migrationsDir,
    environment: config.environment,
    allowed_origins: config.allowedOrigins,
    trust_proxy: config.trustProxy,
    max_body_bytes: config.maxBodyBytes,
    log_level: config.logLevel,
    bootstrap_invite_code: Boolean(config.bootstrapInviteCode),
    max_accounts: config.maxAccounts ?? 0,
    pairing_enabled: config.pairingEnabled ?? false,
    account_v2_enabled: config.accountV2Enabled ?? false,
    account_v2_register_enabled: config.accountV2RegisterEnabled,
    sync_enabled: config.syncEnabled,
    chat_relay_enabled: config.chatRelayEnabled,
    tls_enabled: Boolean(config.tlsCertPath && config.tlsKeyPath),
  };
}

/* ------------------------------------------------------------------ */
/* /readyz                                                             */
/* ------------------------------------------------------------------ */

export interface ReadyProbeSource {
  readyProbe(): { ok: true } | { ok: false; error: string };
  userVersion(): number;
}

export interface ReadyPayload {
  status: 200 | 503;
  body: {
    ok: boolean;
    service: "maltese-relation-worker";
    environment: string;
    db: "ok" | "error";
    user_version: number;
    uptime_seconds: number;
    server_time_utc: string;
  };
}

/**
 * 就绪探针：`SELECT 1` + `BEGIN IMMEDIATE`/`ROLLBACK` 写锁探测，
 * 不建临时表、不动 8 张业务表，因此不会破坏 schema 契约。
 */
export function buildReadyzPayload(
  source: ReadyProbeSource,
  config: ServerConfig,
  startedAtMs: number,
  nowMs: number = Date.now(),
): ReadyPayload {
  const probe = source.readyProbe();
  const uptimeSeconds = Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
  return {
    status: probe.ok ? 200 : 503,
    body: {
      ok: probe.ok,
      service: "maltese-relation-worker",
      environment: config.environment,
      db: probe.ok ? "ok" : "error",
      user_version: source.userVersion(),
      uptime_seconds: uptimeSeconds,
      server_time_utc: new Date(nowMs).toISOString(),
    },
  };
}
