import {
  LIMITS,
  UUID_PATTERN,
  isPlainObject,
  isSensitiveFieldName,
  type FieldClass,
  type ValidationIssue,
} from "./core.ts";

export type ValidationResult<T> =
  | { ok: true; value: T; cleaned: PresenceCleanInfo }
  | { ok: false; status: 400; issues: ValidationIssue[] };
/* ------------------------------------------------------------------ */
/* PetPresence DTO（严格白名单，三种模式：full / put / datachannel）      */
/* ------------------------------------------------------------------ */

/** 粗粒度动作枚举（docs/research-relationship-plugin.md 附录 A，12 个）。 */
export const NETWORK_ACTIONS = [
  "idle",
  "attention",
  "working",
  "affectionate",
  "eating",
  "sleeping",
  "celebrate",
  "playing",
  "held",
  "shy",
  "relax",
  "upset",
] as const;
export type NetworkAction = (typeof NETWORK_ACTIONS)[number];

export const PET_CHARACTERS = ["xiaobai", "xiaojimao", "duo", "unknown"] as const;
export type PetCharacter = (typeof PET_CHARACTERS)[number];

export const SLEEP_MODES = ["manual", "idle"] as const;
export type SleepMode = (typeof SLEEP_MODES)[number];

export const PLATFORMS = ["windows", "macos", "linux", "android", "ios", "unknown"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const VITALS_FIELDS = ["energy", "mood", "bond", "focus"] as const;
export type VitalsField = (typeof VITALS_FIELDS)[number];

export interface PetVitals {
  energy: number;
  mood: number;
  bond: number;
  focus: number;
}

/** 完整快照 DTO（服务端 / GET 响应 / 白名单测试的 canonical 形状）。 */
export interface PetPresence {
  account_id: string;
  display_name: string;
  character_id: PetCharacter;
  online: boolean;
  action: NetworkAction;
  vitals: PetVitals;
  sleep_mode: SleepMode | null;
  status_text?: string;
  updated_at: number;
  seq: number;
}

/** 客户端 PUT /v1/presence 的请求体（account_id/display_name/updated_at 由服务端派生）。 */
export interface PresencePutRequest {
  relation_id: string;
  seq: number;
  character_id: PetCharacter;
  online: boolean;
  action: NetworkAction;
  vitals: PetVitals;
  sleep_mode: SleepMode | null;
  status_text?: string;
}

/** DataChannel `t:"presence"` 的载荷（不含 account/display_name，身份由通道确定）。 */
export interface PresenceSignal {
  seq: number;
  online: boolean;
  action: NetworkAction;
  vitals: PetVitals;
  sleep_mode: SleepMode | null;
  status_text?: string;
  ts: number;
}

export type PresenceMode = "full" | "put" | "datachannel";

export const PRESENCE_FIELDS = Object.freeze({
  full: [
    "account_id",
    "display_name",
    "character_id",
    "online",
    "action",
    "vitals",
    "sleep_mode",
    "status_text",
    "updated_at",
    "seq",
  ] as const,
  put: [
    "relation_id",
    "seq",
    "character_id",
    "online",
    "action",
    "vitals",
    "sleep_mode",
    "status_text",
  ] as const,
  datachannel: [
    "seq",
    "online",
    "action",
    "vitals",
    "sleep_mode",
    "status_text",
    "ts",
  ] as const,
});

export type PresenceFieldClass = FieldClass;

/** 白名单优先：status_text 命中 allowed，不会被 text 词根误伤。 */
export function classifyPresenceField(
  name: string,
  mode: PresenceMode = "full",
): PresenceFieldClass {
  if ((PRESENCE_FIELDS[mode] as readonly string[]).includes(name)) return "allowed";
  if (isSensitiveFieldName(name)) return "sensitive";
  return "unknown";
}

const DISPLAY_NAME_PATTERN = /^[^\u0000-\u001F\u007F]{1,24}$/u;

export interface StatusTextCleanup {
  text: string;
  truncated: boolean;
  changed: boolean;
  removedLink: boolean;
  removedHtml: boolean;
}

/**
 * status_text 清洗（文档要求：≤40 字、去换行/链接/HTML/控制字符）：
 *  NFKC → 去 HTML 标签 → 去链接 → 换行折叠成空格 → 去控制/零宽字符
 *  → 连续空格折叠 → 去首尾空白 → 按 code point 截到 40 字。
 */
export function cleanStatusText(raw: string): StatusTextCleanup {
  const original = raw;
  let text = raw.normalize("NFKC");

  const removedHtml = /<[^>]*>/.test(text);
  text = text.replace(/<[^>]*>/g, " ");

  const removedLink = /\b(?:https?:\/\/|www\.)\S+/i.test(text);
  text = text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ");

  text = text.replace(/[\t\n\r\f\v]+/g, " ");
  text = text.replace(
    /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,
    "",
  );
  text = text.replace(/ {2,}/g, " ").trim();

  const chars = Array.from(text);
  const truncated = chars.length > LIMITS.statusTextChars;
  if (truncated) {
    text = chars.slice(0, LIMITS.statusTextChars).join("").trimEnd();
  }
  return {
    text,
    truncated,
    changed: text !== original,
    removedLink,
    removedHtml,
  };
}

export interface PresenceCleanInfo {
  statusText?: string;
  statusTextTruncated: boolean;
  statusTextChanged: boolean;
  statusTextRemovedLink: boolean;
  statusTextRemovedHtml: boolean;
}

export interface PresenceValidationOptions {
  mode: PresenceMode;
  /** 注入当前时间（毫秒），便于测试；默认 Date.now()。 */
  now?: number;
  pastSkewMs?: number;
  futureSkewMs?: number;
}

export type PresenceValidation<T> =
  | { ok: true; value: T; cleaned: PresenceCleanInfo }
  | { ok: false; status: 400; issues: ValidationIssue[] };

export function validatePetPresence(
  input: unknown,
  options: { mode: "full"; now?: number },
): PresenceValidation<PetPresence>;
export function validatePetPresence(
  input: unknown,
  options: { mode: "put"; now?: number },
): PresenceValidation<PresencePutRequest>;
export function validatePetPresence(
  input: unknown,
  options: { mode: "datachannel"; now?: number },
): PresenceValidation<PresenceSignal>;
export function validatePetPresence(
  input: unknown,
  options: PresenceValidationOptions,
): PresenceValidation<PetPresence | PresencePutRequest | PresenceSignal> {
  const mode = options.mode;
  const now = options.now ?? Date.now();
  const pastSkew = options.pastSkewMs ?? 10 * 60_000;
  const futureSkew = options.futureSkewMs ?? 5 * 60_000;
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(input)) {
    return {
      ok: false,
      status: 400,
      issues: [{ field: "$", code: "invalid_body", detail: "body 必须是 JSON 对象" }],
    };
  }

  const allowed = PRESENCE_FIELDS[mode] as readonly string[];
  const accepted: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (allowed.includes(key)) {
      accepted[key] = input[key];
    } else if (isSensitiveFieldName(key)) {
      issues.push({
        field: key,
        code: "sensitive_field",
        detail: "不允许携带聊天/剪贴板/通知/待办/窗口/路径/token 类字段",
      });
    } else {
      issues.push({ field: key, code: "unknown_field", detail: "字段不在 PetPresence 白名单内" });
    }
  }

  const requiredByMode: Record<PresenceMode, readonly string[]> = {
    full: [
      "account_id",
      "display_name",
      "character_id",
      "online",
      "action",
      "vitals",
      "sleep_mode",
      "updated_at",
      "seq",
    ],
    put: ["relation_id", "seq", "character_id", "online", "action", "vitals", "sleep_mode"],
    datachannel: ["seq", "online", "action", "vitals", "sleep_mode", "ts"],
  };
  for (const field of requiredByMode[mode]) {
    if (!(field in accepted)) {
      issues.push({ field, code: "missing_field", detail: "必填字段缺失" });
    }
  }

  /* account_id / relation_id：UUID */
  for (const uuidField of ["account_id", "relation_id"] as const) {
    if (!(uuidField in accepted)) continue;
    const value = accepted[uuidField];
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
      issues.push({ field: uuidField, code: "invalid_format", detail: "必须是 UUID" });
    }
  }

  /* display_name：1..24 可见字符 */
  let displayName: string | undefined;
  if ("display_name" in accepted) {
    const value = accepted["display_name"];
    if (typeof value !== "string" || !DISPLAY_NAME_PATTERN.test(value.trim())) {
      issues.push({
        field: "display_name",
        code: "invalid_format",
        detail: "1-24 字符，不含控制字符",
      });
    } else {
      displayName = value.trim();
    }
  }

  /* character_id */
  let characterId: PetCharacter | undefined;
  if ("character_id" in accepted) {
    const value = accepted["character_id"];
    if (typeof value !== "string" || !(PET_CHARACTERS as readonly string[]).includes(value)) {
      issues.push({
        field: "character_id",
        code: "invalid_format",
        detail: `必须是 ${PET_CHARACTERS.join(" / ")} 之一`,
      });
    } else {
      characterId = value as PetCharacter;
    }
  }

  /* online */
  let online: boolean | undefined;
  if ("online" in accepted) {
    if (typeof accepted["online"] !== "boolean") {
      issues.push({ field: "online", code: "invalid_type", detail: "必须是布尔值" });
    } else {
      online = accepted["online"];
    }
  }

  /* action：12 个粗粒度枚举 */
  let action: NetworkAction | undefined;
  if ("action" in accepted) {
    const value = accepted["action"];
    if (typeof value !== "string" || !(NETWORK_ACTIONS as readonly string[]).includes(value)) {
      issues.push({
        field: "action",
        code: "invalid_format",
        detail: `必须是 ${NETWORK_ACTIONS.join(" / ")} 之一`,
      });
    } else {
      action = value as NetworkAction;
    }
  }

  /* vitals：0–5 整数，嵌套白名单 */
  let vitals: PetVitals | undefined;
  if ("vitals" in accepted) {
    const raw = accepted["vitals"];
    if (!isPlainObject(raw)) {
      issues.push({ field: "vitals", code: "invalid_type", detail: "必须是对象" });
    } else {
      const parsed: Partial<PetVitals> = {};
      let vitalsOk = true;
      for (const key of Object.keys(raw)) {
        if (!(VITALS_FIELDS as readonly string[]).includes(key)) {
          issues.push({
            field: `vitals.${key}`,
            code: isSensitiveFieldName(key) ? "sensitive_field" : "unknown_field",
            detail: "vitals 只允许 energy/mood/bond/focus",
          });
          vitalsOk = false;
        }
      }
      for (const field of VITALS_FIELDS) {
        const value = raw[field];
        if (!(field in raw)) {
          issues.push({ field: `vitals.${field}`, code: "missing_field", detail: "必填" });
          vitalsOk = false;
        } else if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > 5
        ) {
          issues.push({
            field: `vitals.${field}`,
            code: "out_of_range",
            detail: "必须是 0-5 的整数",
          });
          vitalsOk = false;
        } else {
          parsed[field] = value;
        }
      }
      if (vitalsOk) vitals = parsed as PetVitals;
    }
  }

  /* sleep_mode：null / manual / idle */
  let sleepMode: SleepMode | null | undefined;
  if ("sleep_mode" in accepted) {
    const value = accepted["sleep_mode"];
    if (value === null) {
      sleepMode = null;
    } else if (typeof value === "string" && (SLEEP_MODES as readonly string[]).includes(value)) {
      sleepMode = value as SleepMode;
    } else {
      issues.push({
        field: "sleep_mode",
        code: "invalid_format",
        detail: "必须是 null / manual / idle（布尔 false 不再接受）",
      });
    }
  }

  /* status_text */
  let statusText: string | undefined;
  let statusTextTruncated = false;
  let statusTextChanged = false;
  let statusTextRemovedLink = false;
  let statusTextRemovedHtml = false;
  if ("status_text" in accepted) {
    const value = accepted["status_text"];
    if (typeof value !== "string") {
      issues.push({ field: "status_text", code: "invalid_type", detail: "必须是字符串" });
    } else {
      const cleaned = cleanStatusText(value);
      if (cleaned.text.length === 0) {
        issues.push({
          field: "status_text",
          code: "invalid_format",
          detail: "清洗后为空，请客户端直接省略该字段",
        });
      } else {
        statusText = cleaned.text;
        statusTextTruncated = cleaned.truncated;
        statusTextChanged = cleaned.changed;
        statusTextRemovedLink = cleaned.removedLink;
        statusTextRemovedHtml = cleaned.removedHtml;
      }
    }
  }

  /* updated_at（秒） / ts（毫秒） / seq */
  let updatedAt = 0;
  if ("updated_at" in accepted) {
    const value = accepted["updated_at"];
    const nowSeconds = Math.floor(now / 1000);
    if (typeof value !== "number" || !Number.isInteger(value)) {
      issues.push({ field: "updated_at", code: "invalid_type", detail: "必须是整数秒" });
    } else if (value < nowSeconds - 3600 || value > nowSeconds + 300) {
      issues.push({ field: "updated_at", code: "out_of_range", detail: "updated_at 超出允许范围" });
    } else {
      updatedAt = value;
    }
  }

  let ts = 0;
  if ("ts" in accepted) {
    const value = accepted["ts"];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      issues.push({ field: "ts", code: "invalid_type", detail: "必须是整数毫秒" });
    } else if (value < now - pastSkew || value > now + futureSkew) {
      issues.push({ field: "ts", code: "out_of_range", detail: "ts 时钟偏移过大" });
    } else {
      ts = value;
    }
  }

  let seq = 0;
  if ("seq" in accepted) {
    const value = accepted["seq"];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 2_147_483_647
    ) {
      issues.push({ field: "seq", code: "out_of_range", detail: "必须是 0..2^31-1 的整数" });
    } else {
      seq = value;
    }
  }

  if (issues.length > 0) return { ok: false, status: 400, issues };

  const cleaned: PresenceCleanInfo = {
    statusText,
    statusTextTruncated,
    statusTextChanged,
    statusTextRemovedLink,
    statusTextRemovedHtml,
  };
  if (statusText === undefined) delete cleaned.statusText;

  if (mode === "full") {
    const value: PetPresence = {
      account_id: accepted["account_id"] as string,
      display_name: displayName as string,
      character_id: characterId as PetCharacter,
      online: online as boolean,
      action: action as NetworkAction,
      vitals: vitals as PetVitals,
      sleep_mode: sleepMode as SleepMode | null,
      updated_at: updatedAt,
      seq,
    };
    if (statusText !== undefined) value.status_text = statusText;
    return { ok: true, value, cleaned };
  }

  if (mode === "put") {
    const value: PresencePutRequest = {
      relation_id: accepted["relation_id"] as string,
      seq,
      character_id: characterId as PetCharacter,
      online: online as boolean,
      action: action as NetworkAction,
      vitals: vitals as PetVitals,
      sleep_mode: sleepMode as SleepMode | null,
    };
    if (statusText !== undefined) value.status_text = statusText;
    return { ok: true, value, cleaned };
  }

  const value: PresenceSignal = {
    seq,
    online: online as boolean,
    action: action as NetworkAction,
    vitals: vitals as PetVitals,
    sleep_mode: sleepMode as SleepMode | null,
    ts,
  };
  if (statusText !== undefined) value.status_text = statusText;
  return { ok: true, value, cleaned };
}
