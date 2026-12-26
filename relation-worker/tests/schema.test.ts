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

test("迁移文件包含足球邀请且 v2 只增不改", () => {
  const files = readdirSync(path.join(root, "migrations")).filter((file) => file.endsWith(".sql"));
  assert.deepEqual(files.sort(), ["0001_init.sql", "0002_pairing.sql", "0003_soccer.sql", "0004_soccer_invitations.sql", "0005_sync.sql"]);
  const v2 = readFileSync(path.join(root, "migrations", "0002_pairing.sql"), "utf8");
  assert.equal(/\b(DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+TABLE\s+\w+\s+RENAME)\b/i.test(v2), false, "v2 迁移不允许删表/删列/改名");
  assert.equal(/\bDELETE\s+FROM\s+(relations|accounts|devices)\b/i.test(v2), false, "v2 迁移不允许清业务数据");
});

test("0001 只建 8 张表，且不含任何群聊表", () => {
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

test("0005_sync.sql：严格三表、精确列白名单与三重红线零豁免", async () => {
  const { isSensitiveFieldName } = await import("../src/core.ts");
  const raw0005 = readFileSync(path.join(root, "migrations", "0005_sync.sql"), "utf8");
  const clean = raw0005.replace(/--.*$/gm, "");
  assert.equal(/\b(CREATE\s+TRIGGER|CREATE\s+VIEW|DROP\s+TABLE|ALTER\s+TABLE)\b/i.test(clean), false, "0005 禁止触发器/视图/删表/改表");

  const stmts = clean.split(";").map((s) => s.trim()).filter(Boolean);
  const parsed = new Map<string, string[]>();
  for (const stmt of stmts) {
    const m = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([A-Za-z0-9_]+)\s*\(/i.exec(stmt);
    if (!m || !m[1]) continue;
    const bodyText = stmt.slice(stmt.indexOf("(") + 1, stmt.lastIndexOf(")"));
    const cols = splitTopLevel(bodyText)
      .filter((def) => !/^(CHECK|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(def))
      .map((def) => def.split(/\s+/)[0]?.replace(/[`"]/g, "").toLowerCase() ?? "");
    parsed.set(m[1].toLowerCase(), cols);
  }

  assert.deepEqual([...parsed.keys()].sort(), ["sync_items", "sync_ops", "sync_state"]);
  assert.deepEqual([...parsed.get("sync_items")!].sort(), [
    "account_id", "item_id", "summary", "completed", "created_at_ms", "completed_at_ms",
    "started_at_ms", "active_since_ms", "elapsed_ms", "updated_at_ms", "server_seq",
    "last_op_id", "deleted", "purge_after_ms", "updated_by_device_id",
  ].sort());
  assert.deepEqual([...parsed.get("sync_ops")!].sort(), ["account_id", "op_id", "item_id", "created_at_ms"].sort());
  assert.deepEqual([...parsed.get("sync_state")!].sort(), [
    "account_id", "sync_seq", "tombstone_floor_seq", "manifest_seq",
    "manifest_updated_at_ms", "manifest_json", "last_cleanup_ms",
  ].sort());

  for (const table of FORBIDDEN_TABLES) {
    assert.equal(parsed.has(table), false, `0005 禁止表 ${table}`);
  }
  for (const [tableName, cols] of parsed) {
    assert.equal(FORBIDDEN_TABLES.includes(tableName), false, `表名命中 FORBIDDEN_TABLES: ${tableName}`);
    assert.equal(isSensitiveFieldName(tableName), false, `表名命中 isSensitiveFieldName: ${tableName}`);
    for (const col of cols) {
      assert.equal(FORBIDDEN_COLUMNS.includes(col), false, `列名命中 FORBIDDEN_COLUMNS: ${tableName}.${col}`);
      assert.equal(isSensitiveFieldName(col), false, `列名命中 isSensitiveFieldName: ${tableName}.${col}`);
    }
  }
  assert.match(clean, /CHECK\s*\(\s*deleted\s*=\s*0\s+OR\s+summary\s*=\s*''\s*\)/i, "墓碑强制 summary 为空串的 CHECK 必须存在");
});

test("每张业务表都带 created_at 或 updated_at 时间戳", () => {
  for (const [table, parsed] of tables) {
    const hasStamp = parsed.columns.some(
      (column) => column === "created_at" || column === "updated_at" || column === "expires_at",
    );
    assert.equal(hasStamp, true, `${table} 缺时间戳列`);
  }
});

/* ------------------------------------------------------------------ */
/* 0002_pairing.sql（T-56 schema v2）                                  */
/* ------------------------------------------------------------------ */

const v2Raw = readFileSync(path.join(root, "migrations", "0002_pairing.sql"), "utf8");
const v2Sql = v2Raw.replace(/--.*$/gm, "");

function parseTables(sqlText: string): Map<string, ParsedTable> {
  const parsed = new Map<string, ParsedTable>();
  const statements = sqlText
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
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
    parsed.set(match[1].toLowerCase(), { definitions, columns });
  }
  return parsed;
}

const tablesV2 = parseTables(v2Sql);

const REQUIRED_TABLES_V2 = [
  "account_credentials",
  "active_partners",
  "blocks",
  "pair_candidates",
  "pair_codes",
  "pair_idempotency",
  "pair_requests",
  "rate_limits",
  "report_audit",
  "reports",
];

test("0002 建 10 张 v2 表，且不引入群聊/聊天表", () => {
  assert.deepEqual([...tablesV2.keys()].sort(), [...REQUIRED_TABLES_V2].sort());
  for (const forbidden of FORBIDDEN_TABLES) {
    assert.equal(tablesV2.has(forbidden), false, `v2 不允许建 ${forbidden} 表`);
  }
});

test("0002 所有表都不含聊天/剪贴板/通知/待办/窗口/路径正文列", () => {
  const violations: string[] = [];
  for (const [table, parsed] of tablesV2) {
    for (const column of parsed.columns) {
      if (FORBIDDEN_COLUMNS.includes(column)) violations.push(`${table}.${column}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("pair_codes：只存 HMAC + 一次性/过期标记，每账号只能有一个 live 码", () => {
  const table = tablesV2.get("pair_codes");
  assert.ok(table, "缺 pair_codes");
  assert.deepEqual(table.columns.sort(), [
    "account_id",
    "code_hmac",
    "code_id",
    "created_at",
    "expires_at",
    "revoked_at",
    "used_at",
  ]);
  const joined = table.definitions.join(" ");
  assert.match(joined, /code_hmac\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i, "码只能存 HMAC");
  assert.match(joined, /CHECK\s*\(\s*expires_at\s*>\s*created_at\s*\)/i);
  assert.equal(table.columns.includes("code"), false, "不允许存明文码");
  assert.match(
    v2Sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_pair_codes_live_account ON pair_codes\(account_id\) WHERE used_at IS NULL AND revoked_at IS NULL/i,
  );
});

test("pair_candidates：7 态状态机 + 双向 requested/confirmed 标记 + 单活跃候选唯一", () => {
  const table = tablesV2.get("pair_candidates");
  assert.ok(table, "缺 pair_candidates");
  const joined = table.definitions.join(" ");
  for (const state of [
    "waiting_reciprocal",
    "awaiting_confirmations",
    "active",
    "cancelled",
    "rejected",
    "expired",
    "blocked",
  ]) {
    assert.ok(joined.includes(`'${state}'`), `缺状态 ${state}`);
  }
  for (const column of ["requested_lo", "requested_hi", "confirmed_lo", "confirmed_hi", "created_by", "resolved_by"]) {
    assert.ok(table.columns.includes(column), `缺 ${column}`);
  }
  assert.match(joined, /CHECK\s*\(\s*account_lo\s*<\s*account_hi\s*\)/i);
  assert.match(
    v2Sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_pair_candidates_pending ON pair_candidates\(account_lo,account_hi\) WHERE state IN \('waiting_reciprocal','awaiting_confirmations'\)/i,
    "同一对人不能同时有两个待确认候选",
  );
});

test("pair_requests：每个码只能产生一条 claim，且不能自领", () => {
  const table = tablesV2.get("pair_requests");
  assert.ok(table, "缺 pair_requests");
  const joined = table.definitions.join(" ");
  assert.match(joined, /code_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  assert.match(joined, /CHECK\s*\(\s*from_account\s*<>\s*to_account\s*\)/i);
});

test("pair_idempotency：按账号 + key 唯一，存请求哈希与首次响应", () => {
  const table = tablesV2.get("pair_idempotency");
  assert.ok(table, "缺 pair_idempotency");
  assert.deepEqual(table.columns.sort(), ["account_id", "created_at", "key", "request_hash", "response_json"]);
  assert.match(table.definitions.join(" "), /PRIMARY\s+KEY\s*\(\s*account_id\s*,\s*key\s*\)/i);
});

test("active_partners：单账号占用主键，并配占用/释放触发器", () => {
  const table = tablesV2.get("active_partners");
  assert.ok(table, "缺 active_partners");
  assert.equal(
    /^account_id\s+TEXT\s+PRIMARY\s+KEY/i.test(table.definitions[0] ?? ""),
    true,
    "active_partners 必须是 account_id 单列主键",
  );
  for (const trigger of [
    "active_partner_before_insert",
    "active_partner_before_update",
    "active_partner_after_insert",
    "active_partner_after_update",
    "active_partner_after_delete",
    "blocked_partner_before_insert",
    "blocked_partner_before_update",
  ]) {
    assert.match(v2Sql, new RegExp(`CREATE TRIGGER IF NOT EXISTS ${trigger}`, "i"), `缺触发器 ${trigger}`);
  }
  assert.match(v2Sql, /RAISE\(ABORT, 'active_partner_conflict'\)/i);
  assert.match(v2Sql, /RAISE\(ABORT, 'blocked_partner'\)/i);
});

test("0002 每张表都带时间戳列（active_partners 是派生占用表，按设计只有 account_id）", () => {
  for (const [table, parsed] of tablesV2) {
    if (table === "active_partners") continue;
    const hasStamp = parsed.columns.some(
      (column) =>
        column === "created_at" || column === "updated_at" || column === "expires_at" || column === "reset_at",
    );
    assert.equal(hasStamp, true, `${table} 缺时间戳列`);
  }
});

test("0002 索引：待确认候选唯一 + 过期扫描 + 限流过期", () => {
  const indexes = [...v2Sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi)].map(
    (match) => match[1],
  );
  for (const expected of ["idx_pair_candidates_pending", "idx_pair_candidates_expiry", "idx_rate_limits_expiry"]) {
    assert.ok(indexes.includes(expected), `缺索引 ${expected}`);
  }
});
