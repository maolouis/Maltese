/**
 * M3 Reminders：配置 CRUD、严格白名单、时间/DND/snooze 校验、跨账号隔离。
 * 服务端只存配置：测试同时断言响应与库里都没有 cron/queue 等调度字段。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  assertStatus,
  call,
  errorBody,
  invite,
  jsonHeaders,
  register,
  setupEnv,
  type Account,
  type Harness,
} from "./support/m1-harness.ts";

const REMINDER_A = "11111111-1111-4111-8111-111111111111";
const REMINDER_B = "22222222-2222-4222-8222-222222222222";

function validReminder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reminder_id: REMINDER_A,
    kind: "water",
    local_time: "09:30",
    repeat_rule: "daily",
    enabled: true,
    snooze_minutes: 10,
    snooze_max: 2,
    updated_at: 123,
    ...overrides,
  };
}

async function firstAccount(harness: Harness): Promise<Account> {
  return register(harness.env, "31415926", "提醒测试 A");
}

async function secondAccount(harness: Harness, first: Account): Promise<Account> {
  const code = await invite(harness.env, first);
  return register(harness.env, code.code, "提醒测试 B", "10.0.0.2");
}

async function put(
  harness: Harness,
  account: Account,
  body: Record<string, unknown> | string,
): Promise<Response> {
  return call(harness.env, "/v1/reminders", {
    method: "PUT",
    headers: jsonHeaders(account.device_token),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function list(harness: Harness, account: Account): Promise<Array<Record<string, unknown>>> {
  const response = await call(harness.env, "/v1/reminders", {
    headers: jsonHeaders(account.device_token),
  });
  await assertStatus(response, 200, "list reminders");
  return (await response.json()) as Array<Record<string, unknown>>;
}

test("GET /v1/reminders：未登录 401，登录后无配置返回空数组", async () => {
  const harness = setupEnv();
  const unauthorized = await call(harness.env, "/v1/reminders");
  await assertStatus(unauthorized, 401, "reminders unauthorized");

  const account = await firstAccount(harness);
  assert.deepEqual(await list(harness, account), []);
});

test("PUT /v1/reminders：创建一条配置并回读，updated_at 由服务端覆盖", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  const response = await put(harness, account, validReminder());
  await assertStatus(response, 200, "put reminder");
  const created = (await response.json()) as Record<string, unknown>;
  assert.equal(created["reminder_id"], REMINDER_A);
  assert.equal(created["kind"], "water");
  assert.equal(created["local_time"], "09:30");
  assert.equal(created["repeat_rule"], "daily");
  assert.equal(created["enabled"], true);
  assert.equal(created["snooze_minutes"], 10);
  assert.equal(created["snooze_max"], 2);
  assert.notEqual(created["updated_at"], 123, "服务端必须用自己的时间");
  assert.ok(Number(created["updated_at"]) > 0);

  const rows = await list(harness, account);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], created);
});

test("PUT /v1/reminders：同 reminder_id upsert 会更新而不是新增", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  await put(harness, account, validReminder());
  const response = await put(
    harness,
    account,
    validReminder({ local_time: "21:45", enabled: false, repeat_rule: "weekdays" }),
  );
  await assertStatus(response, 200, "upsert reminder");
  const updated = (await response.json()) as Record<string, unknown>;
  assert.equal(updated["local_time"], "21:45");
  assert.equal(updated["enabled"], false);
  assert.equal(updated["repeat_rule"], "weekdays");

  const rows = await list(harness, account);
  assert.equal(rows.length, 1, "upsert 不应产生第二行");
});

test("PUT /v1/reminders：未知字段 400 unknown_field", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  const response = await put(harness, account, validReminder({ mood_level: 4 }));
  await assertStatus(response, 400, "unknown field");
  const body = await errorBody(response);
  assert.equal(body.error.code, "unknown_field");
});

test("PUT /v1/reminders：cron/queue/scheduled/webhook/push 一律 400 server_scheduling_field", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const field of ["cron", "queue", "scheduled", "webhook", "push", "next_run_at"]) {
    const response = await put(harness, account, validReminder({ [field]: "x" }));
    await assertStatus(response, 400, `scheduling field ${field}`);
    const body = (await response.json()) as {
      error: { code: string; issues: Array<{ field: string }> };
    };
    assert.equal(body.error.code, "server_scheduling_field", field);
    assert.ok(body.error.issues.some((issue) => issue.field === field), field);
  }
});

test("PUT /v1/reminders：聊天正文/待办标题/路径/通知字段 400 sensitive_field", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const field of ["title", "body", "chat_content", "todo_title", "path", "notification_body"]) {
    const response = await put(harness, account, validReminder({ [field]: "敏感内容" }));
    await assertStatus(response, 400, `sensitive field ${field}`);
    const body = await errorBody(response);
    assert.equal(body.error.code, "sensitive_field", field);
  }
});

test("PUT /v1/reminders：local_time 只接受 24 小时制 HH:MM", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const value of ["24:00", "9:5", "09:60", "9:30", "0930", "09:30:00", ""]) {
    const response = await put(harness, account, validReminder({ local_time: value }));
    await assertStatus(response, 400, `local_time ${value}`);
    const body = await errorBody(response);
    assert.equal(body.error.code, "invalid_format", value);
  }
  for (const value of ["00:00", "09:30", "23:59"]) {
    const response = await put(harness, account, validReminder({ local_time: value }));
    await assertStatus(response, 200, `valid local_time ${value}`);
  }
});

test("PUT /v1/reminders：repeat_rule 支持 daily/weekdays，其它值 400", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const rule of ["daily", "weekdays"]) {
    const response = await put(harness, account, validReminder({ repeat_rule: rule }));
    await assertStatus(response, 200, rule);
  }
  const invalid = await put(harness, account, validReminder({ repeat_rule: "weekends" }));
  await assertStatus(invalid, 400, "invalid repeat_rule");
});

test("PUT /v1/reminders：DND 起止必须成对，跨天区间也接受", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  const missingEnd = await put(harness, account, validReminder({ quiet_hours_start: "22:00" }));
  await assertStatus(missingEnd, 400, "dnd missing end");
  const missingStart = await put(harness, account, validReminder({ quiet_hours_end: "08:00" }));
  await assertStatus(missingStart, 400, "dnd missing start");

  const crossing = await put(
    harness,
    account,
    validReminder({ quiet_hours_start: "22:30", quiet_hours_end: "07:15" }),
  );
  await assertStatus(crossing, 200, "dnd crossing midnight");
  const body = (await crossing.json()) as Record<string, unknown>;
  assert.equal(body["quiet_hours_start"], "22:30");
  assert.equal(body["quiet_hours_end"], "07:15");
});

test("PUT /v1/reminders：timezone 必须是合法 IANA 名", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const zone of ["Asia/Shanghai", "America/New_York", "UTC"]) {
    const response = await put(harness, account, validReminder({ timezone: zone }));
    await assertStatus(response, 200, zone);
  }
  for (const zone of ["Mars/Olympus", "Asia/Shanghai; rm -rf", "x".repeat(65)]) {
    const response = await put(harness, account, validReminder({ timezone: zone }));
    await assertStatus(response, 400, `bad timezone ${zone}`);
  }
});

test("PUT /v1/reminders：snooze_minutes 只允许 5/10/15", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const minutes of [5, 10, 15]) {
    const response = await put(harness, account, validReminder({ snooze_minutes: minutes }));
    await assertStatus(response, 200, `snooze ${minutes}`);
  }
  for (const minutes of [7, 0, 20, "10"]) {
    const response = await put(harness, account, validReminder({ snooze_minutes: minutes }));
    await assertStatus(response, 400, `bad snooze ${minutes}`);
  }
});

test("PUT /v1/reminders：snooze_max 是 0–3 的整数", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const value of [0, 1, 2, 3]) {
    const response = await put(harness, account, validReminder({ snooze_max: value }));
    await assertStatus(response, 200, `snooze_max ${value}`);
  }
  for (const value of [-1, 4, 1.5, "3"]) {
    const response = await put(harness, account, validReminder({ snooze_max: value }));
    await assertStatus(response, 400, `bad snooze_max ${value}`);
  }
});

test("PUT /v1/reminders：kind/enabled/reminder_id 类型与枚举校验", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  for (const kind of ["water", "off_work", "stand_up"]) {
    const response = await put(harness, account, validReminder({ kind, reminder_id: REMINDER_B }));
    await assertStatus(response, 200, kind);
  }
  const badKind = await put(harness, account, validReminder({ kind: "sleep" }));
  await assertStatus(badKind, 400, "bad kind");
  const badEnabled = await put(harness, account, validReminder({ enabled: "true" }));
  await assertStatus(badEnabled, 400, "bad enabled");
  const badId = await put(harness, account, validReminder({ reminder_id: "not-a-uuid" }));
  await assertStatus(badId, 400, "bad reminder_id");
});

test("GET /v1/reminders：跨账号完全隔离", async () => {
  const harness = setupEnv();
  const first = await firstAccount(harness);
  const second = await secondAccount(harness, first);
  await put(harness, first, validReminder());
  assert.equal((await list(harness, first)).length, 1);
  assert.deepEqual(await list(harness, second), []);
});

test("PUT /v1/reminders：不能抢占其他账号的 reminder_id", async () => {
  const harness = setupEnv();
  const first = await firstAccount(harness);
  const second = await secondAccount(harness, first);
  await put(harness, first, validReminder());
  const response = await put(harness, second, validReminder());
  await assertStatus(response, 403, "cross-account put");
  const body = await errorBody(response);
  assert.equal(body.error.code, "reminder_forbidden");
});

test("DELETE /v1/reminders/:id：删除本人配置后可再次创建", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  await put(harness, account, validReminder());
  const deleted = await call(harness.env, `/v1/reminders/${REMINDER_A}`, {
    method: "DELETE",
    headers: jsonHeaders(account.device_token),
  });
  await assertStatus(deleted, 200, "delete reminder");
  assert.deepEqual(await list(harness, account), []);

  const again = await call(harness.env, `/v1/reminders/${REMINDER_A}`, {
    method: "DELETE",
    headers: jsonHeaders(account.device_token),
  });
  await assertStatus(again, 404, "delete missing reminder");

  const recreate = await put(harness, account, validReminder({ local_time: "18:00" }));
  await assertStatus(recreate, 200, "recreate reminder");
});

test("DELETE /v1/reminders/:id：跨账号 403、非法 id 400", async () => {
  const harness = setupEnv();
  const first = await firstAccount(harness);
  const second = await secondAccount(harness, first);
  await put(harness, first, validReminder());

  const cross = await call(harness.env, `/v1/reminders/${REMINDER_A}`, {
    method: "DELETE",
    headers: jsonHeaders(second.device_token),
  });
  await assertStatus(cross, 403, "cross-account delete");

  const invalid = await call(harness.env, "/v1/reminders/not-a-uuid", {
    method: "DELETE",
    headers: jsonHeaders(first.device_token),
  });
  await assertStatus(invalid, 400, "invalid reminder id");
});

test("GET /v1/reminders：没登录不能读，登出式空 token 401", async () => {
  const harness = setupEnv();
  const response = await call(harness.env, "/v1/reminders", {
    headers: { authorization: "Bearer not-a-token" },
  });
  await assertStatus(response, 401, "bad token");
});

test("GET /v1/reminders：响应不含 cron/queue 等调度字段，数据库也只有 12 列", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  await put(harness, account, validReminder());
  const rows = await list(harness, account);
  const serialized = JSON.stringify(rows).toLowerCase();
  for (const forbidden of ["cron", "queue", "scheduled", "webhook", "push"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  const columns = harness.d1.query<{ name: string }>("PRAGMA table_info(reminder_configs)");
  assert.deepEqual(
    columns.map((column) => column.name).sort(),
    [
      "account_id",
      "enabled",
      "kind",
      "local_time",
      "quiet_hours_end",
      "quiet_hours_start",
      "reminder_id",
      "repeat_rule",
      "snooze_max",
      "snooze_minutes",
      "timezone",
      "updated_at",
    ],
  );
});

test("PUT /v1/reminders：非法 JSON 400，空对象给出字段级错误", async () => {
  const harness = setupEnv();
  const account = await firstAccount(harness);
  const broken = await put(harness, account, "{not-json");
  await assertStatus(broken, 400, "broken json");
  const empty = await put(harness, account, {});
  await assertStatus(empty, 400, "empty body");
  const body = (await empty.json()) as { error: { issues: Array<{ field: string }> } };
  assert.ok(body.error.issues.some((issue) => issue.field === "reminder_id"));
  assert.ok(body.error.issues.some((issue) => issue.field === "local_time"));
});

test("health：stage M3、reminders 已实现、服务端仍不调度", async () => {
  const harness = setupEnv();
  const response = await call(harness.env, "/health");
  await assertStatus(response, 200, "health");
  const body = (await response.json()) as {
    stage: string;
    features: Record<string, boolean>;
    implemented: string[];
  };
  assert.equal(body.stage, "M3");
  assert.equal(body.features["server_side_reminders"], false);
  assert.ok(body.implemented.includes("GET /v1/reminders"));
  assert.ok(body.implemented.includes("PUT /v1/reminders"));
  assert.ok(body.implemented.includes("DELETE /v1/reminders/:id"));
});
