/**
 * M3 Reminders：只存本人的提醒配置，服务端不调度、不推送。
 *
 * 契约：
 *  - GET    /v1/reminders       读取本人配置（无则 []）
 *  - PUT    /v1/reminders       按 reminder_id upsert（严格白名单）
 *  - DELETE /v1/reminders/:id   删除本人配置
 *
 * 安全边界：
 *  - 只接受 kind/local_time/repeat_rule/enabled/DND/timezone/snooze；
 *  - cron、queue、scheduled、webhook、push 等服务端调度字段一律 400；
 *  - 聊天正文、待办标题、路径、通知正文等敏感字段沿用 core 的敏感名拦截；
 *  - 跨账号读写一律拒绝，不泄漏他人配置。
 */

import {
  UUID_PATTERN,
  isSensitiveFieldName,
  type ReminderConfig,
  type ReminderKind,
  type ValidationIssue,
} from "./contracts.ts";
import { nowSeconds, changedRows } from "./db.ts";
import { errorResponse, json, readJsonBody, validationError, type RouteContext } from "./http.ts";
import { authenticate } from "./auth.ts";

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const TIMEZONE_PATTERN = /^[A-Za-z0-9_+\-/:]{1,64}$/;
const KINDS: readonly ReminderKind[] = ["water", "off_work", "stand_up"];
const REPEAT_RULES = ["daily", "weekdays"] as const;
const SNOOZE_MINUTES = [5, 10, 15] as const;

/** 服务端只存配置；这些名字一旦出现就是契约违规。 */
const SERVER_SCHEDULING_FIELDS = new Set([
  "cron",
  "cron_expression",
  "schedule",
  "scheduled",
  "scheduled_at",
  "queue",
  "queue_name",
  "webhook",
  "webhooks",
  "push",
  "push_token",
  "dispatch",
  "next_run_at",
  "run_at",
  "job",
  "jobs",
  "task_queue",
  "delayed_until",
]);

const ALLOWED_FIELDS = new Set([
  "reminder_id",
  "kind",
  "local_time",
  "repeat_rule",
  "enabled",
  "quiet_hours_start",
  "quiet_hours_end",
  "timezone",
  "snooze_minutes",
  "snooze_max",
  "updated_at",
]);

interface ReminderRow {
  reminder_id: string;
  account_id: string;
  kind: ReminderKind;
  local_time: string;
  repeat_rule: "daily" | "weekdays";
  enabled: number;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  timezone: string | null;
  snooze_minutes: number | null;
  snooze_max: number | null;
  updated_at: number;
}

interface ParsedReminder {
  config: ReminderConfig;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function issue(field: string, code: ValidationIssue["code"], detail: string): ValidationIssue {
  return { field, code, detail };
}

function isTimezone(value: string): boolean {
  if (!TIMEZONE_PATTERN.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseReminderBody(value: unknown): { ok: true; value: ParsedReminder } | { ok: false; issues: ValidationIssue[] } {
  if (!isRecord(value)) {
    return { ok: false, issues: [issue("body", "invalid_type", "请求体必须是 JSON 对象")] };
  }

  const issues: ValidationIssue[] = [];
  let schedulingField: string | null = null;
  let sensitiveField: string | null = null;
  let unknownField: string | null = null;

  for (const key of Object.keys(value)) {
    if (SERVER_SCHEDULING_FIELDS.has(key)) {
      schedulingField ??= key;
      continue;
    }
    if (!ALLOWED_FIELDS.has(key)) {
      if (isSensitiveFieldName(key)) sensitiveField ??= key;
      else unknownField ??= key;
    }
  }

  if (schedulingField) {
    return {
      ok: false,
      issues: [issue(schedulingField, "unknown_field", "服务端只存配置，不接 cron/queue/scheduled/webhook/push 等调度字段")],
    };
  }
  if (sensitiveField) {
    issues.push(issue(sensitiveField, "sensitive_field", "提醒配置不允许聊天正文、通知正文、待办标题或路径字段"));
  }
  if (unknownField) {
    issues.push(issue(unknownField, "unknown_field", "未知字段"));
  }

  const reminderId = value["reminder_id"];
  if (typeof reminderId !== "string" || !UUID_PATTERN.test(reminderId)) {
    issues.push(issue("reminder_id", "invalid_format", "reminder_id 必须是 UUID"));
  }

  const kind = value["kind"];
  if (typeof kind !== "string" || !KINDS.includes(kind as ReminderKind)) {
    issues.push(issue("kind", "invalid_format", "kind 只能是 water / off_work / stand_up"));
  }

  const localTime = value["local_time"];
  if (typeof localTime !== "string" || !TIME_PATTERN.test(localTime)) {
    issues.push(issue("local_time", "invalid_format", "local_time 必须是 24 小时制 HH:MM"));
  }

  const repeatRule = value["repeat_rule"];
  if (typeof repeatRule !== "string" || !REPEAT_RULES.includes(repeatRule as (typeof REPEAT_RULES)[number])) {
    issues.push(issue("repeat_rule", "invalid_format", "repeat_rule 只能是 daily / weekdays"));
  }

  const enabled = value["enabled"];
  if (typeof enabled !== "boolean") {
    issues.push(issue("enabled", "invalid_type", "enabled 必须是布尔值"));
  }

  const quietStart = value["quiet_hours_start"];
  const quietEnd = value["quiet_hours_end"];
  const hasStart = quietStart !== undefined && quietStart !== null;
  const hasEnd = quietEnd !== undefined && quietEnd !== null;
  if (hasStart !== hasEnd) {
    issues.push(issue(hasStart ? "quiet_hours_end" : "quiet_hours_start", "missing_field", "DND 起止必须同时提供或同时省略"));
  }
  if (hasStart && (typeof quietStart !== "string" || !TIME_PATTERN.test(quietStart))) {
    issues.push(issue("quiet_hours_start", "invalid_format", "quiet_hours_start 必须是 HH:MM"));
  }
  if (hasEnd && (typeof quietEnd !== "string" || !TIME_PATTERN.test(quietEnd))) {
    issues.push(issue("quiet_hours_end", "invalid_format", "quiet_hours_end 必须是 HH:MM"));
  }

  const timezone = value["timezone"];
  if (timezone !== undefined && timezone !== null) {
    if (typeof timezone !== "string" || !isTimezone(timezone)) {
      issues.push(issue("timezone", "invalid_format", "timezone 必须是 IANA 时区名"));
    }
  }

  const snoozeMinutes = value["snooze_minutes"];
  if (snoozeMinutes !== undefined && snoozeMinutes !== null) {
    if (typeof snoozeMinutes !== "number" || !SNOOZE_MINUTES.includes(snoozeMinutes as (typeof SNOOZE_MINUTES)[number])) {
      issues.push(issue("snooze_minutes", "invalid_format", "snooze_minutes 只能是 5 / 10 / 15"));
    }
  }

  const snoozeMax = value["snooze_max"];
  if (snoozeMax !== undefined && snoozeMax !== null) {
    if (typeof snoozeMax !== "number" || !Number.isInteger(snoozeMax) || snoozeMax < 0 || snoozeMax > 3) {
      issues.push(issue("snooze_max", "out_of_range", "snooze_max 必须是 0–3 的整数"));
    }
  }

  const updatedAt = value["updated_at"];
  if (updatedAt !== undefined && (!Number.isInteger(updatedAt) || (updatedAt as number) < 0)) {
    issues.push(issue("updated_at", "invalid_type", "updated_at 必须是非负整数秒"));
  }

  if (issues.length > 0) return { ok: false, issues };

  const config: ReminderConfig = {
    reminder_id: reminderId as string,
    kind: kind as ReminderKind,
    local_time: localTime as string,
    repeat_rule: repeatRule as ReminderConfig["repeat_rule"],
    enabled: enabled as boolean,
    updated_at: nowSeconds(),
    ...(hasStart ? { quiet_hours_start: quietStart as string, quiet_hours_end: quietEnd as string } : {}),
    ...(typeof timezone === "string" ? { timezone } : {}),
    snooze_minutes: typeof snoozeMinutes === "number" ? snoozeMinutes : 10,
    snooze_max: typeof snoozeMax === "number" ? snoozeMax : 3,
  };

  return { ok: true, value: { config } };
}

function rowToConfig(row: ReminderRow): ReminderConfig {
  return {
    reminder_id: row.reminder_id,
    kind: row.kind,
    local_time: row.local_time,
    repeat_rule: row.repeat_rule,
    enabled: row.enabled === 1,
    updated_at: row.updated_at,
    ...(row.quiet_hours_start !== null && row.quiet_hours_end !== null
      ? { quiet_hours_start: row.quiet_hours_start, quiet_hours_end: row.quiet_hours_end }
      : {}),
    ...(row.timezone !== null ? { timezone: row.timezone } : {}),
    ...(row.snooze_minutes !== null ? { snooze_minutes: row.snooze_minutes } : {}),
    ...(row.snooze_max !== null ? { snooze_max: row.snooze_max } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* GET /v1/reminders                                                   */
/* ------------------------------------------------------------------ */

export async function handleReminderList(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "D1 未绑定，无法读取提醒配置");

  const rows = await db
    .prepare(
      `SELECT reminder_id, account_id, kind, local_time, repeat_rule, enabled,
              quiet_hours_start, quiet_hours_end, timezone, snooze_minutes, snooze_max, updated_at
         FROM reminder_configs
        WHERE account_id = ?
        ORDER BY kind, local_time, reminder_id`,
    )
    .bind(auth.account_id)
    .all<ReminderRow>();

  return json((rows.results ?? []).map(rowToConfig));
}

/* ------------------------------------------------------------------ */
/* PUT /v1/reminders                                                   */
/* ------------------------------------------------------------------ */

export async function handleReminderPut(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "D1 未绑定，无法保存提醒配置");

  const body = await readJsonBody(ctx.request);
  if (!body.ok) return body.response;
  const parsed = parseReminderBody(body.value);
  if (!parsed.ok) {
    const hasScheduling = parsed.issues.some((item) =>
      SERVER_SCHEDULING_FIELDS.has(item.field),
    );
    return hasScheduling
      ? errorResponse(400, "server_scheduling_field", "服务端只存提醒配置，不接服务端调度/推送字段", {
          issues: parsed.issues,
        })
      : validationError(400, parsed.issues, "提醒配置校验失败");
  }

  const config = parsed.value.config;
  const existing = await db
    .prepare("SELECT account_id FROM reminder_configs WHERE reminder_id = ? LIMIT 1")
    .bind(config.reminder_id)
    .first<{ account_id: string }>();
  if (existing && existing.account_id !== auth.account_id) {
    return errorResponse(403, "reminder_forbidden", "不能修改其他账号的提醒");
  }

  const now = config.updated_at;
  const quietStart = config.quiet_hours_start ?? null;
  const quietEnd = config.quiet_hours_end ?? null;
  const timezone = config.timezone ?? null;
  const snoozeMinutes = config.snooze_minutes ?? 10;
  const snoozeMax = config.snooze_max ?? 3;

  if (existing) {
    const updated = await db
      .prepare(
        `UPDATE reminder_configs
            SET kind = ?, local_time = ?, repeat_rule = ?, enabled = ?,
                quiet_hours_start = ?, quiet_hours_end = ?, timezone = ?,
                snooze_minutes = ?, snooze_max = ?, updated_at = ?
          WHERE reminder_id = ? AND account_id = ?`,
      )
      .bind(
        config.kind,
        config.local_time,
        config.repeat_rule,
        config.enabled ? 1 : 0,
        quietStart,
        quietEnd,
        timezone,
        snoozeMinutes,
        snoozeMax,
        now,
        config.reminder_id,
        auth.account_id,
      )
      .run();
    if (changedRows(updated) !== 1) {
      return errorResponse(409, "reminder_conflict", "提醒配置更新失败，请重试");
    }
  } else {
    try {
      await db
        .prepare(
          `INSERT INTO reminder_configs
             (reminder_id, account_id, kind, local_time, repeat_rule, enabled,
              quiet_hours_start, quiet_hours_end, timezone, snooze_minutes, snooze_max, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          config.reminder_id,
          auth.account_id,
          config.kind,
          config.local_time,
          config.repeat_rule,
          config.enabled ? 1 : 0,
          quietStart,
          quietEnd,
          timezone,
          snoozeMinutes,
          snoozeMax,
          now,
        )
        .run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unique constraint|constraint failed/i.test(message)) {
        return errorResponse(409, "reminder_conflict", "提醒配置已存在，请刷新后重试");
      }
      return errorResponse(500, "internal_error", "提醒配置写入失败");
    }
  }

  return json(config);
}

/* ------------------------------------------------------------------ */
/* DELETE /v1/reminders/:id                                            */
/* ------------------------------------------------------------------ */

export async function handleReminderDelete(ctx: RouteContext): Promise<Response> {
  const auth = await authenticate(ctx.request, ctx.env);
  if (!auth.ok) return auth.response;
  const db = ctx.env.DB;
  if (!db) return errorResponse(503, "database_unavailable", "D1 未绑定，无法删除提醒配置");

  const reminderId = ctx.params["id"] ?? "";
  if (!UUID_PATTERN.test(reminderId)) {
    return validationError(400, [issue("id", "invalid_format", "提醒 id 必须是 UUID")], "提醒 id 格式错误");
  }

  const owned = await db
    .prepare("SELECT account_id FROM reminder_configs WHERE reminder_id = ? LIMIT 1")
    .bind(reminderId)
    .first<{ account_id: string }>();
  if (!owned) return errorResponse(404, "reminder_not_found", "提醒不存在或已删除");
  if (owned.account_id !== auth.account_id) {
    return errorResponse(403, "reminder_forbidden", "不能删除其他账号的提醒");
  }

  const deleted = await db
    .prepare("DELETE FROM reminder_configs WHERE reminder_id = ? AND account_id = ?")
    .bind(reminderId, auth.account_id)
    .run();
  if (changedRows(deleted) !== 1) {
    return errorResponse(409, "reminder_conflict", "提醒删除失败，请重试");
  }

  return json({ reminder_id: reminderId, deleted: true });
}
