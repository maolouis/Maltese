import test from "node:test";
import assert from "node:assert/strict";

import {
  canSnooze,
  dueNow,
  fireKey,
  isReminderDue,
  isWithinDnd,
  isValidTime,
  isValidTimezone,
  localClock,
  nextSnoozeDue,
  parseTime,
  snoozeLimit,
} from "../src/plugins/relation/reminders.ts";

function config(overrides = {}) {
  return {
    reminder_id: "11111111-1111-4111-8111-111111111111",
    kind: "water",
    local_time: "09:30",
    repeat_rule: "daily",
    enabled: true,
    updated_at: 0,
    ...overrides,
  };
}

test("parseTime / isValidTime 只接受 24 小时制 HH:MM", () => {
  assert.equal(parseTime("00:00"), 0);
  assert.equal(parseTime("09:30"), 570);
  assert.equal(parseTime("23:59"), 1439);
  for (const bad of ["24:00", "9:5", "09:60", "0930", "", "09:30:00"]) {
    assert.equal(parseTime(bad), null, bad);
    assert.equal(isValidTime(bad), false, bad);
  }
});

test("localClock 按 Asia/Shanghai 换算日期、周几和分钟", () => {
  const monday = localClock(new Date("2026-12-07T01:30:00Z"), "Asia/Shanghai");
  assert.deepEqual(
    { date: monday.date, weekday: monday.weekday, hour: monday.hour, minute: monday.minute, minutes: monday.minutes },
    { date: "2026-12-07", weekday: 1, hour: 9, minute: 30, minutes: 570 },
  );

  const sunday = localClock(new Date("2026-12-06T01:30:00Z"), "Asia/Shanghai");
  assert.equal(sunday.date, "2026-12-06");
  assert.equal(sunday.weekday, 0);

  const utc = localClock(new Date("2026-12-07T00:00:00Z"), "UTC");
  assert.equal(utc.date, "2026-12-07");
  assert.equal(utc.minutes, 0);
});

test("localClock 遇到非法时区退回系统时区而不抛错", () => {
  assert.doesNotThrow(() => localClock(new Date(), "Mars/Olympus"));
  assert.equal(isValidTimezone("Asia/Shanghai"), true);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(""), false);
});

test("isWithinDnd 支持同日与跨天区间，start=end 视为关闭", () => {
  assert.equal(isWithinDnd("12:00", "14:00", 13 * 60), true);
  assert.equal(isWithinDnd("12:00", "14:00", 14 * 60), false, "区间右开");
  assert.equal(isWithinDnd("22:30", "07:15", 23 * 60), true);
  assert.equal(isWithinDnd("22:30", "07:15", 6 * 60), true);
  assert.equal(isWithinDnd("22:30", "07:15", 12 * 60), false);
  assert.equal(isWithinDnd("10:00", "10:00", 10 * 60), false);
  assert.equal(isWithinDnd(undefined, undefined, 600), false);
});

test("isReminderDue 按 local_time + 时区命中，非目标分钟不响", () => {
  const now = new Date("2026-12-07T01:30:00Z");
  const shanghai = config({ timezone: "Asia/Shanghai", local_time: "09:30" });
  assert.equal(isReminderDue(shanghai, now), true);
  assert.equal(isReminderDue(shanghai, new Date("2026-12-07T01:31:00Z")), false);
  assert.equal(isReminderDue({ ...shanghai, enabled: false }, now), false);
});

test("isReminderDue 的 weekdays 跳过 Sat/Sun，daily 不受影响", () => {
  const sunday = new Date("2026-12-06T01:30:00Z");
  const monday = new Date("2026-12-07T01:30:00Z");
  const weekdays = config({ timezone: "Asia/Shanghai", repeat_rule: "weekdays" });
  const daily = config({ timezone: "Asia/Shanghai", repeat_rule: "daily" });

  assert.equal(isReminderDue(weekdays, sunday), false, "周日不响");
  assert.equal(isReminderDue(weekdays, monday), true, "周一会响");
  assert.equal(isReminderDue(daily, sunday), true, "daily 周日也会响");
});

test("isReminderDue 在 DND 区间内不响", () => {
  const late = new Date("2026-12-07T15:00:00Z"); // Shanghai 23:00
  const quiet = config({
    timezone: "Asia/Shanghai",
    local_time: "23:00",
    quiet_hours_start: "22:00",
    quiet_hours_end: "08:00",
  });
  assert.equal(isReminderDue(quiet, late), false);
  const morning = config({
    timezone: "Asia/Shanghai",
    local_time: "09:00",
    quiet_hours_start: "22:00",
    quiet_hours_end: "08:00",
  });
  assert.equal(isReminderDue(morning, new Date("2026-12-07T01:00:00Z")), true, "DND 结束后恢复");
});

test("fireKey 同一天同一分钟稳定，跨天变化；dueNow 依赖它去重", () => {
  const monday = new Date("2026-12-07T01:30:00Z");
  const key = fireKey(config({ timezone: "Asia/Shanghai" }), monday);
  assert.equal(key, fireKey(config({ timezone: "Asia/Shanghai" }), monday));
  assert.match(key, /2026-12-07:09:30$/);

  const configs = [config({ timezone: "Asia/Shanghai" })];
  assert.equal(dueNow(configs, monday, {}).length, 1);
  assert.equal(dueNow(configs, monday, { [configs[0].reminder_id]: key }).length, 0);
  assert.equal(dueNow(configs, new Date("2026-12-08T01:30:00Z"), {}).length, 1);
});

test("贪睡上限默认 3，可配置 0–3；nextSnoozeDue 按分钟顺延", () => {
  assert.equal(snoozeLimit(config()), 3);
  assert.equal(snoozeLimit(config({ snooze_max: 0 })), 0);
  assert.equal(canSnooze(config({ snooze_max: 1 }), 0), true);
  assert.equal(canSnooze(config({ snooze_max: 1 }), 1), false);

  const base = 1_000_000;
  assert.equal(nextSnoozeDue(base, 5), base + 5 * 60_000);
  assert.equal(nextSnoozeDue(base, 15), base + 15 * 60_000);
});
