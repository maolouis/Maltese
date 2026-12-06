/**
 * M1 集成测试夹具：真实 SQLite（node:sqlite）上的 D1 适配层 + Worker fetch。
 * 不登录 Cloudflare、不访问网络、不使用 wrangler。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../../src/index.ts";
import type { Env } from "../../src/db.ts";
import { resetRegisterRateLimitForTests, sha256Hex } from "../../src/auth.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const BASE = "http://relation.local";
export const BOOTSTRAP_CODE = "31415926";

export interface Account {
  account_id: string;
  device_token: string;
  refresh_token: string;
}

export interface Harness {
  d1: SqliteD1;
  env: Env;
}

export function setupEnv(overrides: Partial<Env> = {}): Harness {
  resetRegisterRateLimitForTests();
  const d1 = new SqliteD1();
  d1.applyMigration(readFileSync(path.join(root, "migrations", "0001_init.sql"), "utf8"));
  const env: Env = {
    DB: d1,
    ENVIRONMENT: "test",
    BOOTSTRAP_INVITE_CODE: BOOTSTRAP_CODE,
    DISABLE_RATE_LIMIT: "1",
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

export async function errorBody(response: Response): Promise<{ error: { code: string; message: string; retry_after_seconds?: number } }> {
  return (await response.json()) as { error: { code: string; message: string; retry_after_seconds?: number } };
}

export async function assertStatus(response: Response, expected: number, label: string): Promise<void> {
  if (response.status !== expected) {
    const text = await response.clone().text();
    assert.equal(response.status, expected, `${label}: ${text}`);
  }
}

export async function register(
  env: Env,
  inviteCode: string,
  deviceName = "测试设备",
  ip = "10.0.0.1",
): Promise<Account> {
  const response = await call(env, "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ invite_code: inviteCode, device_name: deviceName }),
  });
  await assertStatus(response, 200, `register(${deviceName})`);
  return (await response.json()) as Account;
}

export async function invite(env: Env, account: Account, ip = "10.0.0.1"): Promise<{ code: string; expires_at: number }> {
  const response = await call(env, "/v1/relations/invite", {
    method: "POST",
    headers: { ...jsonHeaders(account.device_token), "cf-connecting-ip": ip },
    body: "{}",
  });
  await assertStatus(response, 200, "relations/invite");
  return (await response.json()) as { code: string; expires_at: number };
}

export async function accept(
  env: Env,
  account: Account,
  code: string,
): Promise<{ relation_id: string; peer: { account_id: string; display_name: string; character_id: string } }> {
  const response = await call(env, "/v1/relations/accept", {
    method: "POST",
    headers: jsonHeaders(account.device_token),
    body: JSON.stringify({ code }),
  });
  await assertStatus(response, 200, "relations/accept");
  return (await response.json()) as {
    relation_id: string;
    peer: { account_id: string; display_name: string; character_id: string };
  };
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
