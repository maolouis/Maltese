// T-31 前端隐身与错误脱敏测试（Node 26 直接跑 TypeScript）。
//
// 覆盖验收口径：
// - 旧 localStorage 端点键 `maltese-relation:base-url` 模块加载即删除，且永不写回；
// - Tauri 环境走 `relation_request` invoke，非 Tauri 仅在显式 baseUrl 下走 fetch；
// - 网络错误统一为 `NET-01` + request_id，Rust 返回的原始 message/URL 不得透出；
// - `RelationApi` 15 个方法签名保持兼容。

import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import path from "node:path";

// 源码里的相对 import 是 extensionless（Vite/TS 约定）；Node 直跑时补 .ts。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(import.meta.dirname, "..");
const LEGACY_KEY = ["maltese-relation", "base-url"].join(":");
const TOKEN = "a".repeat(64);

function moduleUrl(relative, tag) {
  const url = pathToFileURL(path.join(ROOT, relative));
  return `${url.href}?case=${encodeURIComponent(tag)}`;
}

function installWindow({ tauri = false, invoke = null } = {}) {
  const store = new Map();
  const removed = [];
  const written = [];
  const localStorage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      written.push([key, value]);
      store.set(key, value);
    },
    removeItem(key) {
      removed.push(key);
      store.delete(key);
    },
  };
  const win = { localStorage };
  if (tauri) {
    win.__TAURI_INTERNALS__ = { invoke };
  }
  globalThis.window = win;
  globalThis.isTauri = tauri;
  return { store, removed, written, win };
}

async function importApi(tag) {
  return import(moduleUrl("src/plugins/relation/api.ts", tag));
}

test("旧 maltese-relation:base-url 键在 endpoint 模块加载时删除且永不写回", async () => {
  const env = installWindow();
  env.store.set(LEGACY_KEY, "http://119.91.31.134:8787");
  const endpoint = await import(moduleUrl("src/plugins/relation/endpoint.ts", "legacy-load"));

  assert.equal(env.removed.includes(LEGACY_KEY), true, "模块加载应主动 removeItem 旧键");
  assert.equal(env.store.has(LEGACY_KEY), false, "旧键不应残留");
  assert.equal(
    env.written.some(([key]) => key === LEGACY_KEY),
    false,
    "任何路径都不得把端点写回 localStorage",
  );

  env.store.set(LEGACY_KEY, "http://127.0.0.1:8787");
  endpoint.clearLegacyBaseUrl();
  assert.equal(env.store.has(LEGACY_KEY), false);
  assert.equal(
    env.written.some(([key]) => key === LEGACY_KEY),
    false,
    "显式清理同样只删不写",
  );
});

test("Tauri 判定与端点解析：桌面返回哨兵，浏览器未配置返回空串", async () => {
  installWindow({ tauri: true });
  const endpoint = await import(moduleUrl("src/plugins/relation/endpoint.ts", "resolve"));
  assert.equal(endpoint.isDesktopRuntime(), true);
  assert.equal(endpoint.loadBaseUrl(), endpoint.DESKTOP_SENTINEL);
  assert.equal(endpoint.DESKTOP_SENTINEL, "tauri");

  installWindow({ tauri: false });
  assert.equal(endpoint.isDesktopRuntime(), false);
  assert.equal(endpoint.resolvePreviewEndpoint(), "", "Node/浏览器无 Vite 配置时不应有默认地址");
  assert.equal(endpoint.loadBaseUrl(), "");
});

test("非 Tauri 分支仅在显式 baseUrl 下走 fetch，空 baseUrl 直接 NET-01", async () => {
  installWindow({ tauri: false });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json", "x-request-id": "req-fetch" },
    });
  };

  const { RelationApi } = await importApi("browser-fetch");
  const api = new RelationApi("http://127.0.0.1:8787", null);
  assert.deepEqual(await api.list(), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8787/v1/relations");
  assert.equal(calls[0].init.method, "GET");

  const empty = new RelationApi("", null);
  await assert.rejects(empty.list(), (error) => {
    assert.equal(error.name, "RelationApiError");
    assert.equal(error.code, "NET-01");
    assert.match(error.message, /网络不可用，请稍后重试（NET-01，请求 [0-9a-f]{12}）/);
    assert.doesNotMatch(error.message, /http|119\.91\.31\.134|8787|127\.0\.0\.1/i);
    return true;
  });
});

test("Tauri 分支走 relation_request invoke，不向前端暴露 baseUrl", async () => {
  let captured = null;
  installWindow({
    tauri: true,
    invoke: async (cmd, args) => {
      captured = { cmd, args };
      return { status: 200, body: "[]", requestId: "req-tauri", contractVersion: "v1" };
    },
  });

  const session = {
    account_id: "00000000-0000-4000-8000-000000000000",
    display_name: "我",
    device_token: TOKEN,
    refresh_token: TOKEN,
  };
  const { RelationApi } = await importApi("tauri-invoke");
  const api = new RelationApi("http://119.91.31.134:8787", session);
  assert.deepEqual(await api.list(), []);

  assert.equal(captured.cmd, "relation_request");
  assert.equal(captured.args.method, "GET");
  assert.equal(captured.args.path, "/v1/relations");
  assert.equal(captured.args.token, TOKEN);
  assert.equal(captured.args.body, null);
  assert.equal(typeof captured.args.platform, "string");
  assert.equal(captured.args.appVersion, "2.0.10");
  assert.equal(
    Object.values(captured.args).some((value) => String(value).includes("119.91.31.134")),
    false,
    "invoke 参数中不得出现服务端地址",
  );
});

test("Rust invoke 拒绝对象即使带 URL/原始 message，也只显示 NET-01 + request_id", async () => {
  installWindow({
    tauri: true,
    invoke: async () => {
      throw {
        code: "NET-01",
        message: "connection refused: http://119.91.31.134:8787/v1/relations",
        requestId: "abc123def456",
      };
    },
  });

  const { RelationApi } = await importApi("tauri-redact");
  const api = new RelationApi("tauri", null);
  await assert.rejects(api.list(), (error) => {
    assert.equal(error.code, "NET-01");
    assert.equal(error.requestId, "abc123def456");
    assert.equal(error.message, "网络不可用，请稍后重试（NET-01，请求 abc123def456）");
    assert.doesNotMatch(error.message, /http|https|119\.91|8787|refused|connection/i);
    return true;
  });
});

test("未知异常描述不回显原文，避免堆栈/URL 泄漏", async () => {
  const { describeError } = await importApi("describe");
  const display = describeError(new Error("GET http://119.91.31.134:8787 failed"));
  assert.equal(display, "操作失败，请稍后重试（APP-01）");
  assert.doesNotMatch(display, /http|119\.91|8787/i);
});

test("RelationApi 契约方法集覆盖账号、配对、关系、状态与提醒", async () => {
  const { RelationApi } = await importApi("methods");
  const api = new RelationApi("", null);
  const methods = [
    "register",
    "login",
    "recover",
    "attachLegacy",
    "refresh",
    "createPairCode",
    "revokePairCode",
    "claim",
    "listCandidates",
    "confirmCandidate",
    "cancelCandidate",
    "rejectCandidate",
    "list",
    "revoke",
    "block",
    "report",
    "revokeDevice",
    "putPresence",
    "getPresence",
    "createRtcSession",
    "postSignal",
    "getSignals",
    "closeRtcSession",
    "listReminders",
    "putReminder",
    "deleteReminder",
  ];
  assert.equal(methods.length, 26);
  for (const name of methods) assert.equal(typeof api[name], "function", `${name} 必须是函数`);
  // 旧的单方邀请入口必须彻底消失。
  assert.equal(api.createInvite, undefined);
  assert.equal(api.accept, undefined);
});

// ---------------------------------------------------------------------------
// T-56 修复轮（QA P1/P2/P3）
// ---------------------------------------------------------------------------

const RAW_CODE = "0123456789abcdef".repeat(4);

test("recover 请求体携带原始 64 位 hex 恢复码，不再二次 SHA-256", async () => {
  let captured = null;
  installWindow({
    tauri: true,
    invoke: async (cmd, args) => {
      captured = { cmd, args };
      return {
        status: 200,
        body: JSON.stringify({
          account_id: "00000000-0000-4000-8000-000000000000",
          device_id: "00000000-0000-4000-8000-000000000001",
          device_token: TOKEN,
          refresh_token: TOKEN,
          recovery_code: RAW_CODE,
        }),
        requestId: "req-recover",
      };
    },
  });

  const { RelationApi, normalizeRecoveryCode, sha256Hex } = await importApi("recover-raw");
  const api = new RelationApi("tauri", null);
  await api.recover({
    account_id: " 00000000-0000-4000-8000-000000000000 ",
    device_name: "新设备",
    password: "a new secure password",
    // 抄写形态：大写 + 连字符 + 空格。
    recovery_code: `${RAW_CODE.toUpperCase().replace(/(.{8})/g, "$1-")}`.trim(),
  });

  assert.equal(captured.cmd, "relation_request");
  assert.equal(captured.args.path, "/v2/auth/recover");
  const body = JSON.parse(captured.args.body);
  assert.equal(body.recovery_code, RAW_CODE, "必须原样发归一化后的 hex");
  assert.match(body.recovery_code, /^[a-f0-9]{64}$/);
  assert.equal(
    body.recovery_code,
    normalizeRecoveryCode(RAW_CODE),
    "归一化只做去空白/连字符 + 小写",
  );
  assert.notEqual(
    body.recovery_code,
    await sha256Hex(RAW_CODE),
    "绝不能把哈希再发一遍（服务端会算第二层哈希 → 必 401）",
  );
});

test("normalizeRecoveryCode 接受横杠/空格/大小写混写", async () => {
  const { normalizeRecoveryCode } = await importApi("normalize-code");
  const variants = [
    RAW_CODE,
    RAW_CODE.toUpperCase(),
    RAW_CODE.replace(/(.{8})/g, "$1-").replace(/-$/, ""),
    `${RAW_CODE.slice(0, 32)}   ${RAW_CODE.slice(32)}`,
    ` ${RAW_CODE.toUpperCase().replace(/(.{8})/g, "$1 - ")} `,
  ];
  for (const variant of variants) {
    assert.equal(normalizeRecoveryCode(variant), RAW_CODE, `归一化失败：${variant}`);
  }
});

test("429 rate_limited 显示本地化文案并带建议等待秒数", async () => {
  installWindow({ tauri: false });
  globalThis.fetch = async (_url, init) => {
    const pathname = String(_url).replace("http://127.0.0.1:8787", "");
    if (pathname === "/v2/auth/register") {
      return new Response(
        JSON.stringify({
          error: { code: "rate_limited", message: "Too many requests.", retry_after_seconds: 42 },
        }),
        { status: 429, headers: { "content-type": "application/json", "x-request-id": "req-429" } },
      );
    }
    return new Response("[]", { status: 200, headers: { "x-request-id": "req-ok" } });
  };

  const { RelationApi, describeError } = await importApi("rate-limited");
  const api = new RelationApi("http://127.0.0.1:8787", null);
  const error = await api
    .register({ display_name: "甲", device_name: "设备", password: "correct horse battery" })
    .then(() => null)
    .catch((reason) => reason);
  assert.ok(error, "429 必须抛错");
  assert.equal(error.code, "rate_limited");
  assert.equal(error.status, 429);
  assert.equal(error.retryAfterSeconds, 42, "响应体里的 retry_after_seconds 要解析出来");

  const zh = describeError(error);
  assert.match(zh, /请求过于频繁，请 42 秒后重试/);
  assert.match(zh, /rate_limited/);
  assert.match(zh, /req-429/);
  assert.doesNotMatch(zh, /Too many requests/);

  const en = describeError(error, { rateLimited: (seconds) => `Too many requests. Try again in ${seconds}s.` });
  assert.match(en, /Too many requests\. Try again in 42s\./);

  // i18n 的 en / zh-CN 两份文案都能直接喂给 describeError。
  const enLocale = await import(
    pathToFileURL(path.join(ROOT, "src/i18n/locales/en.ts")).href + "?case=errors-en"
  );
  const zhLocale = await import(
    pathToFileURL(path.join(ROOT, "src/i18n/locales/zh-CN.ts")).href + "?case=errors-zh"
  );
  assert.match(describeError(error, enLocale.default.relation.errors), /Try again in 42s/);
  assert.match(describeError(error, zhLocale.default.relation.errors), /42 秒后重试/);
  assert.match(enLocale.default.relation.errors.rateLimited(null), /shortly/);
  assert.match(zhLocale.default.relation.errors.rateLimited(null), /稍后重试/);
});

test("配对候选与关系状态对账：active 候选在关系撤销后显示为已解除", async () => {
  const { candidateDisplayState } = await importApi("candidate-display");
  assert.equal(candidateDisplayState({ state: "active" }, "active"), "active");
  assert.equal(candidateDisplayState({ state: "active" }, "revoked"), "revoked");
  assert.equal(candidateDisplayState({ state: "active" }, "blocked"), "revoked");
  assert.equal(candidateDisplayState({ state: "active" }, undefined), "revoked");
  assert.equal(candidateDisplayState({ state: "blocked" }, "revoked"), "blocked");
  assert.equal(candidateDisplayState({ state: "awaiting_confirmations" }, "active"), "awaiting_confirmations");
  assert.equal(candidateDisplayState({ state: "cancelled" }, null), "cancelled");
});

test("配对码字母表：只排除 I/O/0/1，含 L/U/V", async () => {
  const { PAIR_CODE_PATTERN } = await importApi("pair-alphabet");
  assert.equal(PAIR_CODE_PATTERN.test("LDZLUL65QF"), true);
  assert.equal(PAIR_CODE_PATTERN.test("SG4DYF53D3"), true);
  assert.equal(PAIR_CODE_PATTERN.test("UMV2345678"), true);
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHJK"), true);
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHIO"), false);
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHJ0"), false);
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHJ1"), false);
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHJ"), false, "长度必须 10");
  assert.equal(PAIR_CODE_PATTERN.test("ABCDEFGHJKL"), false, "长度必须 10");

  const zh = await import(
    pathToFileURL(path.join(ROOT, "src/i18n/locales/zh-CN.ts")).href + "?case=pair-alphabet-zh"
  );
  const en = await import(
    pathToFileURL(path.join(ROOT, "src/i18n/locales/en.ts")).href + "?case=pair-alphabet-en"
  );
  const zhHint = zh.default.relation.pairing.claimInvalid;
  const enHint = en.default.relation.pairing.claimInvalid;
  assert.doesNotMatch(zhHint, /不含 I、L、O、U/, "旧口径必须消失");
  assert.match(zhHint, /I、O、0、1/);
  assert.match(zhHint, /L、U、V/);
  assert.doesNotMatch(enHint, /no I, L, O, U/, "旧口径必须消失");
  assert.match(enHint, /I, O, 0, 1/);
  assert.match(enHint, /L, U, V/);
});
