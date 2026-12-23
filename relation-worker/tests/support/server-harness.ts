/**
 * Node 服务端集成测试夹具：真实 http.createServer + 临时文件 SQLite。
 * 不启动 wrangler、不访问外网，端口用 0 由内核分配。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, type ServerConfig } from "../../server/config.ts";
import { createRelationServer, type RelationServer } from "../../server/http-bridge.ts";
import type { IpGateOptions } from "../../server/ip-gate.ts";
import { createLogger, type LogLevel } from "../../server/logger.ts";
import { SqliteD1 } from "../../server/sqlite-d1.ts";
import type { Env } from "../../src/db.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS_DIR = path.join(root, "migrations");
export const BOOTSTRAP_INVITE_CODE = "31415926";
export const PAIRING_SECRET = "t56-server-test-pairing-secret-0123456789";
export const TEST_PASSWORD = "correct horse battery";

export interface TestServerOptions {
  gateOptions?: IpGateOptions;
  envOverrides?: Partial<Env>;
  bootstrapCode?: string;
  logLevel?: LogLevel;
  /** 覆盖服务端环境变量（ALLOWED_ORIGINS / TRUST_PROXY 等）。 */
  env?: Record<string, string | undefined>;
  /** 复用已有库文件（重启持久化测试）。 */
  dbPath?: string;
  /** 默认 close 时删除临时目录；跨两次启动复用时置 true。 */
  keepFilesOnClose?: boolean;
}

export interface TestServer {
  baseUrl: string;
  port: number;
  db: SqliteD1;
  gate: RelationServer["gate"];
  server: RelationServer["server"];
  config: ServerConfig;
  logs: string[];
  dbPath: string;
  tmpDir: string;
  fetch(pathname: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const tmpDir = options.dbPath
    ? path.dirname(options.dbPath)
    : mkdtempSync(path.join(tmpdir(), "maltese-relation-"));
  const dbPath = options.dbPath ?? path.join(tmpDir, "relation.sqlite");

  const baseConfig = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DB_PATH: dbPath,
    MIGRATIONS_DIR: MIGRATIONS_DIR,
    ENVIRONMENT: "test",
    ...(options.bootstrapCode === undefined ? { BOOTSTRAP_INVITE_CODE: BOOTSTRAP_INVITE_CODE } : { BOOTSTRAP_INVITE_CODE: options.bootstrapCode }),
    ACCOUNT_V2_ENABLED: "1",
    ACCOUNT_V2_REGISTER_ENABLED: "1",
    PAIRING_ENABLED: "1",
    PAIRING_HMAC_SECRET: PAIRING_SECRET,
    MAX_ACCOUNTS: "20",
    LOG_LEVEL: options.logLevel ?? "info",
    ...options.env,
  });
  const config: ServerConfig = { ...baseConfig, port: 0 };

  const logs: string[] = [];
  const logger = createLogger(config.logLevel, { sink: (line) => logs.push(line) });
  const db = new SqliteD1(dbPath);
  db.migrate(MIGRATIONS_DIR, logger);

  const relationServer = createRelationServer({
    config,
    db,
    logger,
    gateOptions: options.gateOptions,
    envOverrides: options.envOverrides,
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    relationServer.server.once("error", onError);
    relationServer.server.listen(0, "127.0.0.1", () => {
      relationServer.server.off("error", onError);
      resolve();
    });
  });

  const address = relationServer.server.address();
  const port = address && typeof address === "object" ? address.port : 0;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => relationServer.server.close(() => resolve()));
    try {
      db.checkpoint("TRUNCATE");
    } catch {
      // 测试清理失败不影响断言。
    }
    db.close();
    if (!options.keepFilesOnClose) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    db,
    gate: relationServer.gate,
    server: relationServer.server,
    config,
    logs: logs,
    dbPath,
    tmpDir,
    fetch: (pathname, init) => fetch(`http://127.0.0.1:${port}${pathname}`, init),
    close,
  };
}

export function jsonHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

export interface RegisteredAccount {
  account_id: string;
  device_token: string;
  refresh_token: string;
}

/** 独立账号注册（/v2/auth/register）：不再靠邀请码自动建立关系。 */
export async function registerAccount(
  server: TestServer,
  deviceName: string,
  displayName: string = deviceName,
): Promise<RegisteredAccount> {
  const response = await server.fetch("/v2/auth/register", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ display_name: displayName, device_name: deviceName, password: TEST_PASSWORD }),
  });
  if (response.status !== 200) {
    throw new Error(`register failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as RegisteredAccount;
}

export interface PairCandidate {
  candidate_id: string;
  state: string;
  peer: { account_id: string; display_name: string; character_id: string };
  self_requested: boolean;
  peer_requested: boolean;
  self_confirmed: boolean;
  peer_confirmed: boolean;
  relation_id: string | null;
}

export async function createPairCode(
  server: TestServer,
  account: RegisteredAccount,
): Promise<{ code: string; expires_at: number }> {
  const response = await server.fetch("/v1/pairing/code", {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: "{}",
  });
  if (response.status !== 200) {
    throw new Error(`pairing/code failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as { code: string; expires_at: number };
}

export async function claimPairCode(
  server: TestServer,
  account: RegisteredAccount,
  code: string,
): Promise<PairCandidate> {
  const response = await server.fetch("/v1/pairing/claims", {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: JSON.stringify({ code }),
  });
  if (response.status !== 200) {
    throw new Error(`pairing/claims failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as PairCandidate;
}

export async function confirmCandidate(
  server: TestServer,
  account: RegisteredAccount,
  candidateId: string,
): Promise<PairCandidate> {
  const response = await server.fetch(`/v1/pairing/candidates/${candidateId}/confirm`, {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: "{}",
  });
  if (response.status !== 200) {
    throw new Error(`pairing confirm failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as PairCandidate;
}

/** 双向配对：两端各出码互相 claim，再各自 confirm，落成 active 关系。 */
export async function pairAccounts(
  server: TestServer,
  a: RegisteredAccount,
  b: RegisteredAccount,
): Promise<{ relation_id: string; candidate_id: string }> {
  const codeA = await createPairCode(server, a);
  await claimPairCode(server, b, codeA.code);
  const codeB = await createPairCode(server, b);
  const candidate = await claimPairCode(server, a, codeB.code);
  await confirmCandidate(server, a, candidate.candidate_id);
  const active = await confirmCandidate(server, b, candidate.candidate_id);
  if (active.state !== "active" || !active.relation_id) {
    throw new Error(`pairing did not activate: ${JSON.stringify(active)}`);
  }
  return { relation_id: active.relation_id, candidate_id: candidate.candidate_id };
}

export async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}
