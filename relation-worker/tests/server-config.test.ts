import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ConfigError,
  PACKAGE_ROOT,
  buildReadyzPayload,
  describeConfig,
  loadConfig,
} from "../server/config.ts";

const CWD = path.resolve("/work/maltese");
const PKG = path.resolve("/work/maltese/relation-worker");

test("默认值：HOST 127.0.0.1 / PORT 8787 / 16KB / production / migrations 相对包根", () => {
  const config = loadConfig({}, { cwd: CWD, packageRoot: PKG });
  // T-56：默认只监听回环，对外暴露必须显式配置 HOST + TLS。
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.equal(config.environment, "production");
  assert.equal(config.maxBodyBytes, 16 * 1024);
  assert.deepEqual(config.allowedOrigins, ["*"]);
  assert.equal(config.trustProxy, false);
  assert.equal(config.logLevel, "info");
  assert.equal(config.bootstrapInviteCode, undefined);
  assert.equal(config.pairingEnabled, false);
  assert.equal(config.accountV2Enabled, false);
  assert.equal(config.dbPath, path.resolve(CWD, "data/relation.sqlite"));
  assert.equal(config.migrationsDir, path.join(PKG, "migrations"));
  assert.equal(path.isAbsolute(PACKAGE_ROOT), true);
  assert.equal(fs.existsSync(path.join(PACKAGE_ROOT, "migrations", "0001_init.sql")), true);
  assert.equal(fs.existsSync(path.join(PACKAGE_ROOT, "migrations", "0002_pairing.sql")), true);
});

test("合法自定义值全部生效", () => {
  const config = loadConfig(
    {
      HOST: "127.0.0.1",
      PORT: "9000",
      DB_PATH: "/var/lib/maltese-relation/relation.sqlite",
      MIGRATIONS_DIR: "/opt/maltese-relation/migrations",
      ENVIRONMENT: "staging",
      BOOTSTRAP_INVITE_CODE: "31415926",
      ALLOWED_ORIGINS: "http://localhost:1420,https://example.com",
      TRUST_PROXY: "1",
      MAX_BODY_BYTES: "8192",
      LOG_LEVEL: "debug",
    },
    { cwd: CWD, packageRoot: PKG },
  );
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 9000);
  assert.equal(config.dbPath, path.normalize("/var/lib/maltese-relation/relation.sqlite"));
  assert.equal(config.migrationsDir, path.normalize("/opt/maltese-relation/migrations"));
  assert.equal(config.environment, "staging");
  assert.equal(config.bootstrapInviteCode, "31415926");
  assert.deepEqual(config.allowedOrigins, ["http://localhost:1420", "https://example.com"]);
  assert.equal(config.trustProxy, true);
  assert.equal(config.maxBodyBytes, 8192);
  assert.equal(config.logLevel, "debug");

  const described = describeConfig(config);
  assert.equal(described["bootstrap_invite_code"], true);
  assert.equal(JSON.stringify(described).includes("31415926"), false);
});

test("非法配置在启动前失败", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ PORT: "abc" }, /PORT/],
    [{ PORT: "70000" }, /PORT/],
    [{ PORT: "-1" }, /PORT/],
    [{ BOOTSTRAP_INVITE_CODE: "1234567" }, /BOOTSTRAP_INVITE_CODE/],
    [{ BOOTSTRAP_INVITE_CODE: "abcdefgh" }, /BOOTSTRAP_INVITE_CODE/],
    [{ MAX_BODY_BYTES: "20000" }, /MAX_BODY_BYTES/],
    [{ MAX_BODY_BYTES: "512" }, /MAX_BODY_BYTES/],
    [{ TRUST_PROXY: "maybe" }, /TRUST_PROXY/],
    [{ ALLOWED_ORIGINS: "ftp://x" }, /ALLOWED_ORIGINS/],
    [{ ALLOWED_ORIGINS: "*,https://x.example" }, /ALLOWED_ORIGINS/],
    [{ ENVIRONMENT: "prod env" }, /ENVIRONMENT/],
    [{ LOG_LEVEL: "verbose" }, /LOG_LEVEL/],
    [{ HOST: "bad host!" }, /HOST/],
    // T-56：非回环地址必须配 TLS，明文对外监听直接拒绝。
    [{ HOST: "0.0.0.0" }, /HOST|loopback/],
    [{ HOST: "0.0.0.0", TLS_CERT_PATH: "/tmp/cert.pem" }, /TLS/],
    [{ PAIRING_ENABLED: "1" }, /PAIRING_HMAC_SECRET/],
    [{ PAIRING_ENABLED: "1", PAIRING_HMAC_SECRET: "too-short" }, /PAIRING_HMAC_SECRET/],
  ];
  for (const [env, expected] of cases) {
    assert.throws(
      () => loadConfig(env, { cwd: CWD, packageRoot: PKG }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, expected);
        return true;
      },
      JSON.stringify(env),
    );
  }
});

test("BOOTSTRAP 只允许 8 位数字，错误信息不带明文", () => {
  assert.throws(
    () =>
      loadConfig(
        { BOOTSTRAP_INVITE_CODE: "9876543x" },
        { cwd: CWD, packageRoot: PKG },
      ),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.message.includes("9876543x"), false);
      return true;
    },
  );
});

test("/readyz payload：健康 200 / 失败 503", () => {
  const config = loadConfig({}, { cwd: CWD, packageRoot: PKG });
  const now = 1_000_000;
  const healthy = buildReadyzPayload(
    { readyProbe: () => ({ ok: true }), userVersion: () => 1 },
    config,
    now - 5000,
    now,
  );
  assert.equal(healthy.status, 200);
  assert.equal(healthy.body.ok, true);
  assert.equal(healthy.body.db, "ok");
  assert.equal(healthy.body.user_version, 1);
  assert.equal(healthy.body.uptime_seconds, 5);

  const broken = buildReadyzPayload(
    { readyProbe: () => ({ ok: false, error: "database is locked" }), userVersion: () => 1 },
    config,
    now - 1000,
    now,
  );
  assert.equal(broken.status, 503);
  assert.equal(broken.body.ok, false);
  assert.equal(broken.body.db, "error");
  assert.equal(JSON.stringify(broken.body).includes("database is locked"), false);
});
