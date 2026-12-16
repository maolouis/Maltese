// T-56 修复轮：恢复码契约的端到端验证（QA P1 阻断项）。
//
// 客户端 `RelationApi` 直接打真实 Node 服务端（同进程起在 127.0.0.1 随机端口）：
// register → recover（原始 64 位 hex，带空格/连字符/大写）→ 旧设备令牌 401 → 新令牌 200。
// 这条链路能同时抓住「客户端多哈希一次」和「服务端少哈希一次」两类回归。
//
// 只用 `E:\node.js\node.exe`（Node ≥ 22.6 原生 TS 剥离）运行。

import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import path from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(import.meta.dirname, "..");

async function importApi(tag) {
  const url = pathToFileURL(path.join(ROOT, "src/plugins/relation/api.ts"));
  return import(`${url.href}?case=${encodeURIComponent(tag)}`);
}

async function startWorker() {
  const url = pathToFileURL(path.join(ROOT, "relation-worker/tests/support/server-harness.ts")).href;
  const harness = await import(url);
  return harness.startTestServer({});
}

function installWindow() {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => void store.set(key, value),
      removeItem: (key) => void store.delete(key),
    },
  };
  globalThis.isTauri = false;
}

test("register → recover（原始码）→ 旧设备失效 → 新令牌可用", async () => {
  installWindow();
  const { RelationApi } = await importApi("recover-e2e");
  const server = await startWorker();
  try {
    const anonymous = new RelationApi(server.baseUrl, null, () => undefined);
    const created = await anonymous.register({
      display_name: "甲",
      device_name: "旧设备",
      password: "correct horse battery",
    });
    assert.match(created.recovery_code, /^[a-f0-9]{64}$/, "服务端返回原始 64 位小写 hex");

    const oldDevice = new RelationApi(
      server.baseUrl,
      {
        account_id: created.account_id,
        display_name: "甲",
        device_token: created.device_token,
        refresh_token: created.refresh_token,
      },
      () => undefined,
    );
    assert.deepEqual(await oldDevice.list(), []);

    // 抄写形态：大写 + 每 8 位一个连字符 + 中间夹空格，客户端只归一化、不哈希。
    const handwritten = created.recovery_code
      .toUpperCase()
      .replace(/(.{8})/g, "$1-")
      .replace(/-$/, "")
      .replace(/-/g, "- ");
    const recovered = await anonymous.recover({
      account_id: created.account_id,
      device_name: "新设备",
      password: "a new secure password",
      recovery_code: handwritten,
    });
    assert.equal(recovered.account_id, created.account_id);
    assert.notEqual(recovered.device_token, created.device_token);
    assert.match(recovered.recovery_code, /^[a-f0-9]{64}$/, "找回会轮换并再发一个恢复码");
    assert.notEqual(recovered.recovery_code, created.recovery_code);

    const newDevice = new RelationApi(
      server.baseUrl,
      {
        account_id: recovered.account_id,
        display_name: "甲",
        device_token: recovered.device_token,
        refresh_token: recovered.refresh_token,
      },
      () => undefined,
    );
    assert.deepEqual(await newDevice.list(), [], "新设备令牌 200");

    await assert.rejects(oldDevice.list(), (error) => {
      assert.equal(error.status, 401, "旧设备令牌在找回后被撤销");
      return true;
    });
  } finally {
    await server.close();
  }
});

test("错误的恢复码仍然是 401（不会因为客户端归一化而误判成功）", async () => {
  installWindow();
  const { RelationApi } = await importApi("recover-wrong-code");
  const server = await startWorker();
  try {
    const anonymous = new RelationApi(server.baseUrl, null, () => undefined);
    const created = await anonymous.register({
      display_name: "乙",
      device_name: "旧设备",
      password: "correct horse battery",
    });
    const wrong = created.recovery_code.replace(/^./, created.recovery_code[0] === "a" ? "b" : "a");
    await assert.rejects(
      anonymous.recover({
        account_id: created.account_id,
        device_name: "新设备",
        password: "a new secure password",
        recovery_code: wrong,
      }),
      (error) => {
        assert.equal(error.status, 401);
        assert.equal(error.code, "unauthorized");
        return true;
      },
    );
  } finally {
    await server.close();
  }
});
