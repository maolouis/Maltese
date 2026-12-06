// M3 提醒的纯函数：时间解析、时区本地时间、DND、周几、贪睡。
// 不碰 DOM / Tauri，方便 node --test 直接测。

export type ReminderKind = "water" | "off_work" | "stand_up";
export type ReminderRepeatRule = "daily" | "weekdays";

export interface ReminderConfig {
  reminder_id: string;
  kind: ReminderKind;
  local_time: string;
  repeat_rule: ReminderRepeatRule;
  enabled: boolean;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
  timezone?: string;
  snooze_minutes?: number;
  snooze_max?: number;
  updated_at: number;
}

export const REMINDER_KINDS: readonly ReminderKind[] = ["water", "off_work", "stand_up"];

export const REMINDER_LABELS: Record<ReminderKind, { title: string; body: string; hint: string }> = {
  water: {
    title: "喝水提醒",
    body: "该喝水了，起身喝几口。",
    hint: "每工作一小时补一次水",
  },
  off_work: {
    title: "下班提醒",
    body: "到下班时间了，收尾今天的任务。",
    hint: "收尾、保存、关掉工作窗口",
  },
  stand_up: {
    title: "起立提醒",
    body: "该站起来活动一下了。",
    hint: "离开座位两分钟，伸展肩颈",
  },
};

export const DEFAULT_SNOOZE_MINUTES = 10;
export const DEFAULT_SNOOZE_MAX = 3;

export interface LocalClock {
  /** 本地日期 YYYY-MM-DD */
  date: string;
  /** 0=周日 … 6=周六 */
  weekday: number;
  /** 0–23 */
  hour: number;
  /** 0–59 */
  minute: number;
  /** 当天分钟数 0–1439 */
  minutes: number;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function parseTime(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidTime(value: string): boolean {
  return parseTime(value) !== null;
}

export function isValidTimezone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 取指定时区的本地钟面；timezone 非法时退回系统本地时区。 */
export function localClock(now: Date, timezone?: string): LocalClock {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  };
  let zone = timezone;
  if (zone) {
    try {
      new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone }).format(now);
    } catch {
      zone = undefined;
    }
  }
  const parts = new Intl.DateTimeFormat("en-US", zone ? { ...options, timeZone: zone } : options).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const weekday = WEEKDAYS[get("weekday")] ?? now.getDay();
  return {
    date: `${year}-${month}-${day}`,
    weekday,
    hour,
    minute,
    minutes: hour * 60 + minute,
  };
}

/** DND 区间：start === end 视为未启用；跨天（22:30–07:15）按两段判断。 */
export function isWithinDnd(start: string | undefined, end: string | undefined, minutes: number): boolean {
  if (!start || !end) return false;
  const from = parseTime(start);
  const to = parseTime(end);
  if (from === null || to === null || from === to) return false;
  if (from < to) return minutes >= from && minutes < to;
  return minutes >= from || minutes < to;
}

export function isWeekday(weekday: number): boolean {
  return weekday >= 1 && weekday <= 5;
}

/** 一条配置在某一刻是否应该响。 */
export function isReminderDue(config: ReminderConfig, now: Date): boolean {
  if (!config.enabled) return false;
  const clock = localClock(now, config.timezone);
  if (config.repeat_rule === "weekdays" && !isWeekday(clock.weekday)) return false;
  const target = parseTime(config.local_time);
  if (target === null || target !== clock.minutes) return false;
  return !isWithinDnd(config.quiet_hours_start, config.quiet_hours_end, clock.minutes);
}

/** 同一条配置在同一天同一分钟只响一次。 */
export function fireKey(config: ReminderConfig, now: Date): string {
  const clock = localClock(now, config.timezone);
  return `${config.reminder_id}:${clock.date}:${config.local_time}`;
}

export function dueNow(configs: readonly ReminderConfig[], now: Date, lastFired: Record<string, string>): ReminderConfig[] {
  return configs.filter((config) => {
    if (!isReminderDue(config, now)) return false;
    return lastFired[config.reminder_id] !== fireKey(config, now);
  });
}

export interface SnoozeState {
  count: number;
  due_at: number;
}

export function snoozeLimit(config: ReminderConfig): number {
  return config.snooze_max ?? DEFAULT_SNOOZE_MAX;
}

export function snoozeMinutes(config: ReminderConfig): number {
  return config.snooze_minutes ?? DEFAULT_SNOOZE_MINUTES;
}

export function canSnooze(config: ReminderConfig, used: number): boolean {
  return used < snoozeLimit(config);
}

export function nextSnoozeDue(nowMs: number, minutes: number): number {
  return nowMs + minutes * 60_000;
}

export function activeLabel(kind: ReminderKind): string {
  return REMINDER_LABELS[kind]?.title ?? "提醒";
}

export function reminderBody(kind: ReminderKind): string {
  return REMINDER_LABELS[kind]?.body ?? "该休息一下了。";
}
