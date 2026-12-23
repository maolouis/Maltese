/**
 * M1/M2/M3 集成测试夹具：真实 SQLite（node:sqlite）上的 D1 适配层 + Worker fetch。
 * 不登录 Cloudflare、不访问网络、不使用 wrangler。
 *
 * T-56 之后账号与配对的入口变了：
 *  - 账号走 `/v2/auth/register`（独立账号，不再靠邀请码自动绑定关系）；
 *  - 关系走双向配对：双方各自出码并互相 claim，然后各自 confirm。
 * 本文件把这两步封装成 `register` / `pairAccounts`，旧的单方邀请入口只用于
 * 断言它返回 426。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../../src/index.ts";
import type { Env } from "../../src/db.ts";
import { resetRegisterRateLimitForTests, sha256Hex } from "../../src/auth.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const migrationsDir = path.join(root, "migrations");

export const BASE = "http://relation.local";
export const BOOTSTRAP_CODE = "31415926";
export const PAIRING_SECRET = "t56-test-pairing-hmac-secret-0123456789";
export const TEST_PASSWORD = "correct horse battery";

export interface Account {
  account_id: string;
  device_token: string;
  refresh_token: string;
  display_name?: string;
  recovery_code?: string;
}

export interface Harness {
  d1: SqliteD1;
  env: Env;
}

export function setupEnv(overrides: Partial<Env> = {}): Harness {
  resetRegisterRateLimitForTests();
  const d1 = new SqliteD1();
  d1.migrateAll(migrationsDir);
  const env: Env = {
    DB: d1,
    ENVIRONMENT: "test",
    BOOTSTRAP_INVITE_CODE: BOOTSTRAP_CODE,
    DISABLE_RATE_LIMIT: "1",
    ACCOUNT_V2_ENABLED: "1",
    ACCOUNT_V2_REGISTER_ENABLED: "1",
    PAIRING_ENABLED: "1",
    PAIRING_HMAC_SECRET: PAIRING_SECRET,
    MAX_ACCOUNTS: "20",
    ...overrides,
  };
  return { d1, env };
}

export function call(env: Env, pathname: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${pathname}`, init), env);
}

export function jsonHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  return headers;
}

export async function errorBody(response: Response): Promise<{ error: { code: string; message: string; retry_after_seconds?: number; state?: string } }> {
  return (await response.json()) as { error: { code: string; message: string; retry_after_seconds?: number; state?: string } };
}

export async function assertStatus(response: Response, expected: number, label: string): Promise<void> {
  if (response.status !== expected) {
    const text = await response.clone().text();
    assert.equal(response.status, expected, `${label}: ${text}`);
  }
}

/** 独立账号注册（/v2/auth/register），不再自动建立任何关系。 */
export async function register(
  env: Env,
  deviceName = "测试设备",
  ip = "10.0.0.1",
  displayName = deviceName,
): Promise<Account> {
  const response = await call(env, "/v2/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
    body: JSON.stringify({ display_name: displayName, device_name: deviceName, password: TEST_PASSWORD }),
  });
  await assertStatus(response, 200, `register(${deviceName})`);
  const body = (await response.json()) as Account;
  return { ...body, display_name: displayName };
}

export async function pairCode(env: Env, account: Account, ip = "10.0.0.1"): Promise<{ code: string; expires_at: number }> {
  const response = await call(env, "/v1/pairing/code", {
    method: "POST",
    headers: { ...jsonHeaders(account.device_token), "x-real-ip": ip },
    body: "{}",
  });
  await assertStatus(response, 200, "pairing/code");
  return (await response.json()) as { code: string; expires_at: number };
}

export interface CandidateView {
  candidate_id: string;
  state: string;
  peer: { account_id: string; display_name: string; character_id: string };
  self_requested: boolean;
  peer_requested: boolean;
  self_confirmed: boolean;
  peer_confirmed: boolean;
  relation_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export async function claim(
  env: Env,
  account: Account,
  code: string,
  idempotencyKey?: string,
): Promise<CandidateView> {
  const headers: Record<string, string> = jsonHeaders(account.device_token);
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const response = await call(env, "/v1/pairing/claims", {
    method: "POST",
    headers,
    body: JSON.stringify({ code }),
  });
  await assertStatus(response, 200, "pairing/claims");
  return (await response.json()) as CandidateView;
}

export async function confirm(env: Env, account: Account, candidateId: string): Promise<CandidateView> {
  const response = await call(env, `/v1/pairing/candidates/${candidateId}/confirm`, {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: "{}",
  });
  await assertStatus(response, 200, "pairing confirm");
  return (await response.json()) as CandidateView;
}

/**
 * 完整双向配对：A 出码 → B claim；B 出码 → A claim；两端各自 confirm。
 * 返回建好的 relation_id 与两端看到的候选视图。
 */
export async function pairAccounts(
  env: Env,
  a: Account,
  b: Account,
): Promise<{ relation_id: string; candidate_id: string }> {
  const codeA = await pairCode(env, a);
  const firstClaim = await claim(env, b, codeA.code);
  assert.equal(firstClaim.state, "waiting_reciprocal", "单向 claim 后应等待对方回配");
  const codeB = await pairCode(env, b);
  const secondClaim = await claim(env, a, codeB.code);
  assert.equal(secondClaim.state, "awaiting_confirmations", "双向 claim 后应等待双端确认");
  const confirmedA = await confirm(env, a, secondClaim.candidate_id);
  assert.equal(confirmedA.state, "awaiting_confirmations", "单端确认不应直接生效");
  const confirmedB = await confirm(env, b, secondClaim.candidate_id);
  assert.equal(confirmedB.state, "active", "双端确认后应为 active");
  assert.ok(confirmedB.relation_id, "active 候选必须带 relation_id");
  return { relation_id: confirmedB.relation_id, candidate_id: secondClaim.candidate_id };
}

export async function listRelations(
  env: Env,
  account: Account,
): Promise<Array<{ relation_id: string; peer: Record<string, unknown>; status: string }>> {
  const response = await call(env, "/v1/relations", {
    method: "GET",
    headers: jsonHeaders(account.device_token),
  });
  await assertStatus(response, 200, "relations list");
  return (await response.json()) as Array<{
    relation_id: string;
    peer: Record<string, unknown>;
    status: string;
  }>;
}

export function countAccounts(d1: SqliteD1): number {
  return Number(d1.scalar<number>("SELECT COUNT(*) FROM accounts"));
}

export async function hashOfCode(code: string): Promise<string> {
  return sha256Hex(code);
}
