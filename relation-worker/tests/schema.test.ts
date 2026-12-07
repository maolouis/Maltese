import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(root, "migrations", "0001_init.sql");
const rawSql = readFileSync(migrationPath, "utf8");
const sql = rawSql.replace(/--.*$/gm, "");

const REQUIRED_TABLES = [
  "accounts",
  "devices",
  "relations",
  "relation_invites",
  "presence_snapshots",
  "rtc_sessions",
  "rtc_signals",
  "reminder_configs",
];

const FORBIDDEN_TABLES = [
  "group",
  "groups",
  "group_members",
  "group_messages",
  "group_invites",
  "chats",
  "chat",
  "messages",
  "clipboard",
  "clipboard_history",
  "notifications",
  "todos",
];

const FORBIDDEN_COLUMNS = [
  "message",
  "messages",
  "text",
  "body",
  "content",
  "chat",
  "chat_text",
  "chat_message",
  "clipboard",
  "clipboard_text",
  "clipboard_history",
  "notification",
  "notification_body",
  "todo",
  "todo_text",
  "todo_title",
  "title",
  "window",
  "window_title",
  "window_x",
  "path",
  "file_path",
  "filename",
  "html",
  "markdown",
  "transcript",
  "attachment",
  "screenshot",
  "image",
  "image_url",
];

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | null = null;
  for (const char of text) {
    if (quote !== null) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts.filter(Boolean);
}

const statements = sql
  .split(";")
  .map((statement) => statement.trim())
  .filter(Boolean);

interface ParsedTable {
  definitions: string[];
  columns: string[];
}

const tables = new Map<string, ParsedTable>();
for (const statement of statements) {
  const match = /CREATE TABLE(?: IF NOT EXISTS)?\s+([A-Za-z0-9_]+)\s*\(/i.exec(statement);
  if (!match || match[1] === undefined) continue;
  const start = statement.indexOf("(");
  const end = statement.lastIndexOf(")");
  const body = statement.slice(start + 1, end);
  const definitions = splitTopLevel(body);
  const constraintPrefix = /^(CHECK|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CONSTRAINT)\b/i;
  const columns = definitions
    .filter((definition) => !constraintPrefix.test(definition))
    .map((definition) => definition.split(/\s+/)[0]?.replace(/[`"]/g, "").toLowerCase() ?? "");
  tables.set(match[1].toLowerCase(), { definitions, columns });
}

test("迁移文件唯一为 0001_init.sql", () => {
  const files = readdirSync(path.join(root, "migrations")).filter((file) => file.endsWith(".sql"));
  assert.deepEqual(files, ["0001_init.sql"]);
});

test("只建 8 张表，且不含任何群聊表", () => {
  const actual = [...tables.keys()].sort();
  assert.deepEqual(actual, [...REQUIRED_TABLES].sort());
  for (const forbidden of FORBIDDEN_TABLES) {
    assert.equal(tables.has(forbidden), false, `不允许建 ${forbidden} 表`);
  }
  assert.equal(/CREATE\s+(TRIGGER|VIEW)/i.test(sql), false, "M0 不引入触发器/视图");
});

test("所有表都不含聊天/剪贴板/通知/待办/窗口/路径正文列", () => {
  const violations: string[] = [];
  for (const [table, parsed] of tables) {
    for (const column of parsed.columns) {
      if (FORBIDDEN_COLUMNS.includes(column)) violations.push(`${table}.${column}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("devices：只存两枚 token 的 SHA-256（64 hex），不存明文", () => {
  const table = tables.get("devices");
  assert.ok(table, "缺 devices");
  assert.deepEqual(table.columns.sort(), [
    "account_id",
    "app_version",
    "created_at",
    "device_id",
    "device_name",
    "device_token_hash",
    "last_seen_at",
    "platform",
    "refresh_token_hash",
    "revoked_at",
    "token_issued_at",
  ]);
  const joined = table.definitions.join(" ");
  assert.match(joined, /device_token_hash\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  assert.match(joined, /refresh_token_hash\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  assert.match(joined, /length\s*\(\s*device_token_hash\s*\)\s*=\s*64/i);
});

test("presence_snapshots：account_id 单行 + vitals 0–5 + action/sleep_mode 枚举", () => {
  const table = tables.get("presence_snapshots");
  assert.ok(table, "缺 presence_snapshots");
  assert.deepEqual(table.columns.sort(), [
    "account_id",
    "action",
    "bond",
    "character_id",
    "energy",
    "focus",
    "mood",
    "online",
    "seq",
    "sleep_mode",
    "status_text",
    "updated_at",
  ]);
  const joined = table.definitions.join(" ");
  const singleColumnPk =
    /^account_id\s+TEXT\s+PRIMARY\s+KEY/i.test(table.definitions[0] ?? "") ||
    /PRIMARY\s+KEY\s*\(\s*account_id\s*\)/i.test(joined);
  assert.equal(singleColumnPk, true, "必须是 account_id 单列主键（每账号一行）");
  assert.equal(
    /PRIMARY\s+KEY\s*\(\s*account_id\s*,/i.test(joined),
    false,
    "不允许复合主键——多行会击穿 2.88 万写/天预算",
  );
  assert.match(joined, /length\s*\(\s*status_text\s*\)\s*<=\s*40/i, "status_text 长度硬约束缺失");
  for (const vital of ["energy", "mood", "bond", "focus"]) {
    assert.match(
      joined,
      new RegExp(`${vital}\\s+INTEGER\\s+NOT\\s+NULL\\s+CHECK\\s*\\(\\s*${vital}\\s+BETWEEN\\s+0\\s+AND\\s+5\\)`, "i"),
      `${vital} 0-5 约束缺失`,
    );
  }
  assert.match(joined, /action\s+TEXT\s+NOT\s+NULL\s+CHECK/i);
  assert.match(joined, /sleep_mode\s+TEXT\s+CHECK/i);
});

test("rtc_signals：120s TTL、SDP/ICE/bye 字节上限与 four-kind 枚举写进 CHECK", () => {
  const table = tables.get("rtc_signals");
  assert.ok(table, "缺 rtc_signals");
  const joined = table.definitions.join(" ");
  assert.match(joined, /expires_at\s*=\s*created_at\s*\+\s*120/i, "120s TTL 约束缺失");
  assert.match(joined, /kind\s+IN\s*\(\s*'offer'\s*,\s*'answer'\s*,\s*'ice'\s*,\s*'bye'\s*\)/i);
  assert.match(joined, /payload_bytes\s+BETWEEN\s+1\s+AND\s+8192/i, "SDP 8KB 约束缺失");
  assert.match(joined, /payload_bytes\s+BETWEEN\s+1\s+AND\s+2048/i, "ICE 2KB 约束缺失");
  assert.match(joined, /payload_bytes\s*<=\s*2048/i, "bye 2KB 约束缺失");
  assert.ok(table.columns.includes("payload_bytes"));
  assert.ok(table.columns.includes("session_id"));
  assert.ok(table.columns.includes("from_account"));
  assert.ok(table.columns.includes("consumed_at"));
});

test("relations：字典序 lo/hi + 唯一约束防止双向重复", () => {
  const table = tables.get("relations");
  assert.ok(table, "缺 relations");
  const joined = table.definitions.join(" ");
  assert.match(joined, /UNIQUE\s*\(\s*account_lo\s*,\s*account_hi\s*\)/i);
  assert.match(joined, /CHECK\s*\(\s*account_lo\s*<\s*account_hi\s*\)/i);
  assert.ok(table.columns.includes("requested_by"));
  assert.ok(table.columns.includes("status"));
});

test("accounts：邀请码 / 恢复码只存哈希", () => {
  const table = tables.get("accounts");
  assert.ok(table, "缺 accounts");
  assert.ok(table.columns.includes("invite_code_hash"));
  assert.ok(table.columns.includes("recovery_code_hash"));
  assert.equal(table.columns.includes("invite_code"), false);
});

test("reminder_configs 只存配置（时间/时区/DND/snooze），SQL 无调度原语", () => {
  const table = tables.get("reminder_configs");
  assert.ok(table, "缺 reminder_configs");
  assert.deepEqual(table.columns.sort(), [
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
  ]);
  const joined = table.definitions.join(" ");
  assert.match(joined, /snooze_minutes\s+IN\s*\(\s*5\s*,\s*10\s*,\s*15\s*\)/i);
  assert.match(joined, /snooze_max\s+BETWEEN\s+0\s+AND\s+3/i);
  assert.equal(/\b(cron|queue|scheduled|webhook|push)\b/i.test(sql), false, "服务端不得出现调度/推送原语");
});

test("外键覆盖完整（至少 10 处 REFERENCES）", () => {
  const references = sql.match(/REFERENCES\s+[A-Za-z0-9_]+\s*\(\s*[A-Za-z0-9_]+\s*\)/gi) ?? [];
  assert.ok(references.length >= 10, `REFERENCES 数量 ${references.length} < 10`);
});

test("索引齐全（10 个具名索引）", () => {
  const indexes = [...sql.matchAll(/CREATE\s+INDEX\s+([A-Za-z0-9_]+)/gi)].map((match) => match[1]);
  const expected = [
    "idx_devices_account",
    "idx_relations_lo",
    "idx_relations_hi",
    "idx_relation_invites_inviter",
    "idx_presence_updated",
    "idx_rtc_sessions_relation",
    "idx_rtc_sessions_peer",
    "idx_rtc_signals_session",
    "idx_rtc_signals_expires",
    "idx_reminder_configs_account",
  ];
  assert.deepEqual([...indexes].sort(), [...expected].sort());
});

test("每张业务表都带 created_at 或 updated_at 时间戳", () => {
  for (const [table, parsed] of tables) {
    const hasStamp = parsed.columns.some(
      (column) => column === "created_at" || column === "updated_at" || column === "expires_at",
    );
    assert.equal(hasStamp, true, `${table} 缺时间戳列`);
  }
});
