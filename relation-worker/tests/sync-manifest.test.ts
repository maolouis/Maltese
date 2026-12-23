/**
 * T-70 移动端功能清单（/v1/sync/mobile-manifest 及 /v1/sync/manifest 别名）契约与安全测试。
 * 覆盖：默认空清单只读 GET、MOBILE_MANIFEST_ALLOWLIST 服务端常量覆盖、非法 id 400 vs 白名单外合法 id 丢弃、
 * entries 数量上限 50、seq 服务端自增与客户端传值忽略、并发 PUT、405 Allow、跨账号隔离。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { MOBILE_MANIFEST_ALLOWLIST } from "../src/sync-validation.ts";
import { call, jsonHeaders, register, setupEnv } from "./support/m1-harness.ts";

interface ManifestBody {
  seq: number;
  updated_at_ms: number;
  entries: { id: string; kind: string; name: string; route: string }[];
}

test("MOBILE_MANIFEST_ALLOWLIST 常量为受控静态条目（内置 todo，非用户可注入插件）", () => {
  assert.deepEqual(MOBILE_MANIFEST_ALLOWLIST.todo, { kind: "builtin", name: "待办", route: "todo" });
});

test("默认 GET 返回 {seq:0, updated_at_ms:0, entries:[]} 平铺结构且不写库（不创建 sync_state 行）", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "phone");

  // 即使客户端误带 Content-Type: application/json 与空 body，GET 也不能因 readJsonBody 报 400
  const res = await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) });
  assert.equal(res.status, 200);
  const body = (await res.json()) as ManifestBody;
  assert.deepEqual(body, { seq: 0, updated_at_ms: 0, entries: [] });

  const rows = await d1.prepare("SELECT COUNT(*) AS n FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
  assert.equal(Number(rows?.n), 0, "纯读 GET 不创建 sync_state 行");
});

test("PUT 白名单覆盖：强制使用服务端常量 kind/name/route，客户端伪造 route/name/kind 被忽略", async () => {
  const { d1, env } = setupEnv();
  const a = await register(env, "phone");

  const canary = "绝不入库的路由金丝雀-https://evil.example";
  const put = await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({
      seq: 99999,
      updated_at_ms: 1,
      entries: [
        { id: "todo", name: canary, kind: "evil-plugin", route: canary },
        { id: "video-automation", name: "未知功能", route: "javascript:alert(1)" },
        { id: "chat", name: "聊天", kind: "plugin", route: "chat" },
      ],
      extra_unknown_field: canary,
    }),
  });
  assert.equal(put.status, 200);
  const body = (await put.json()) as ManifestBody;
  assert.equal(body.seq, 1, "客户端传入 seq=99999 被忽略，服务端从 1 开始自增");
  assert.ok(body.updated_at_ms > 1_700_000_000_000, "客户端 updated_at_ms=1 被忽略，使用服务端时间");
  assert.deepEqual(body.entries, [{ id: "todo", kind: "builtin", name: "待办", route: "todo" }]);

  const rawState = await d1.prepare("SELECT manifest_json FROM sync_state WHERE account_id = ?").bind(a.account_id).first<{ manifest_json: string }>();
  assert.ok(rawState);
  assert.ok(!rawState.manifest_json.includes(canary), "manifest_json 中绝不出现被过滤内容");
  assert.ok(!rawState.manifest_json.includes("video-automation"));
  assert.ok(!rawState.manifest_json.includes("evil.example"));

  // GET 回读与 PUT 返回一致（持久化）
  const getBody = (await (await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) })).json()) as ManifestBody;
  assert.deepEqual(getBody, body);

  // 第二次 PUT：seq 严格 +1，重复 todo 去重，空数组可清空
  const put2 = (await (await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ entries: [{ id: "todo" }, { id: "todo" }] }),
  })).json()) as ManifestBody;
  assert.equal(put2.seq, 2);
  assert.equal(put2.entries.length, 1);

  const put3 = (await (await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ entries: [] }),
  })).json()) as ManifestBody;
  assert.equal(put3.seq, 3);
  assert.deepEqual(put3.entries, []);
});

test("manifest 校验：>50 条 400、缺失/非数组 entries 400、非对象 entry 与非法 id 格式 400 且不回显恶意 id", async () => {
  const { env } = setupEnv();
  const a = await register(env, "phone");
  const h = jsonHeaders(a.device_token);
  const evilId = "BAD-ID-金丝雀-<script>alert(1)</script>";

  const badBodies: unknown[] = [
    {},
    { entries: "todo" },
    { entries: null },
    { entries: Array.from({ length: 51 }, () => ({ id: "todo" })) },
    { entries: [null] },
    { entries: [123] },
    { entries: ["todo"] },
    { entries: [{}] },
    { entries: [{ id: 123 }] },
    { entries: [{ id: "" }] },
    { entries: [{ id: evilId }] },
    { entries: [{ id: "a".repeat(65) }] },
    { entries: [{ id: "../escape" }] },
    { entries: [{ id: "has space" }] },
    { entries: [{ id: "UpperCase" }] },
  ];
  for (const body of badBodies) {
    const res = await call(env, "/v1/sync/mobile-manifest", { method: "PUT", headers: h, body: JSON.stringify(body) });
    assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(body).slice(0, 80)}`);
    const text = await res.text();
    assert.ok(!text.includes(evilId), "错误响应绝不回显客户端提交的非法 id");
  }

  // 恰好 50 个合法格式 id（其中 49 个不在白名单被过滤）是允许的，返回 200
  const fifty = await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: h,
    body: JSON.stringify({ entries: Array.from({ length: 50 }, (_, i) => ({ id: `custom-${i}` })) }),
  });
  assert.equal(fifty.status, 200);
  assert.deepEqual(((await fifty.json()) as ManifestBody).entries, []);
});

test("路径别名与方法 Allow：/v1/sync/manifest 别名等价、不支持的方法返回 405 Allow 'GET, PUT'", async () => {
  const { env } = setupEnv();
  const a = await register(env, "phone");
  const h = jsonHeaders(a.device_token);

  const putAlias = await call(env, "/v1/sync/manifest", {
    method: "PUT",
    headers: h,
    body: JSON.stringify({ entries: [{ id: "todo" }] }),
  });
  assert.equal(putAlias.status, 200);

  const getPrimary = (await (await call(env, "/v1/sync/mobile-manifest", { headers: h })).json()) as ManifestBody;
  const getAlias = (await (await call(env, "/v1/sync/manifest", { headers: h })).json()) as ManifestBody;
  assert.deepEqual(getPrimary, getAlias);

  for (const path of ["/v1/sync/mobile-manifest", "/v1/sync/manifest"]) {
    for (const method of ["POST", "DELETE", "PATCH"]) {
      const res = await call(env, path, { method, headers: h, body: "{}" });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "GET, PUT");
    }
  }
});

test("并发 PUT 原子串行自增：10 个并发 PUT 后 seq 严格等于 10 且条目为最后一次合法写入之一", async () => {
  const { env } = setupEnv();
  const a = await register(env, "phone");

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      call(env, "/v1/sync/mobile-manifest", {
        method: "PUT",
        headers: jsonHeaders(a.device_token),
        body: JSON.stringify({ entries: [{ id: "todo" }] }),
      }).then((r) => r.json() as Promise<ManifestBody>),
    ),
  );
  assert.deepEqual(results.map((r) => r.seq).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const finalGet = (await (await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) })).json()) as ManifestBody;
  assert.equal(finalGet.seq, 10);
});

test("跨账号隔离与 401：各账号 manifest 独立存储，未鉴权请求返回 401", async () => {
  const { env } = setupEnv();
  const a = await register(env, "A手机", "10.2.0.1");
  const b = await register(env, "B手机", "10.2.1.1");

  await call(env, "/v1/sync/mobile-manifest", {
    method: "PUT",
    headers: jsonHeaders(a.device_token),
    body: JSON.stringify({ entries: [{ id: "todo" }] }),
  });

  const bManifest = (await (await call(env, "/v1/sync/mobile-manifest", { headers: jsonHeaders(b.device_token) })).json()) as ManifestBody;
  assert.deepEqual(bManifest, { seq: 0, updated_at_ms: 0, entries: [] });

  assert.equal((await call(env, "/v1/sync/mobile-manifest", {})).status, 401);
  assert.equal((await call(env, "/v1/sync/mobile-manifest", { method: "PUT", body: JSON.stringify({ entries: [] }) })).status, 401);
});

test("开关关闭时 manifest 与整个 sync 路由一致返回 503 sync_disabled", async () => {
  const { env } = setupEnv();
  const a = await register(env, "phone");
  const off = { ...env, SYNC_ENABLED: "0" };
  assert.equal((await call(off, "/v1/sync/mobile-manifest", { headers: jsonHeaders(a.device_token) })).status, 503);
  assert.equal((await call(off, "/v1/sync/manifest", { headers: jsonHeaders(a.device_token) })).status, 503);
});
