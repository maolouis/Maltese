// M3 提醒设置面板：三种提醒、时间/重复、DND、时区、贪睡；以及正在响的提醒。
// 只做 UI 与 API 绑定；调度在 reminderRuntime.ts，纯函数在 reminders.ts。

import { useEffect, useMemo, useState } from "react";
import { Bell, BellRing, Clock, Moon, Trash2 } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { RelationApi, RelationApiError } from "./api";
import {
  DEFAULT_SNOOZE_MAX,
  DEFAULT_SNOOZE_MINUTES,
  REMINDER_KINDS,
  REMINDER_LABELS,
  isWithinDnd,
  isValidTime,
  isValidTimezone,
  localClock,
  snoozeLimit,
  type ReminderConfig,
  type ReminderKind,
  type ReminderRepeatRule,
} from "./reminders";
import {
  REMINDER_CLEARED_EVENT,
  REMINDER_FIRED_EVENT,
  dismissActive,
  loadActiveReminder,
  loadReminders,
  pauseReminders,
  refreshReminderRuntime,
  resumeReminders,
  snoozeActive,
  type ActiveReminder,
} from "./reminderRuntime";
import "./RemindersPanel.css";

interface Draft {
  reminder_id: string;
  enabled: boolean;
  local_time: string;
  repeat_rule: ReminderRepeatRule;
  dnd: boolean;
  dnd_start: string;
  dnd_end: string;
  timezone: string;
  snooze_minutes: number;
  snooze_max: number;
}

interface Props {
  api: RelationApi;
  accountId: string;
}

const LOCAL_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
})();

function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const value = (Math.random() * 16) | 0;
    return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
  });
}

function defaultDraft(kind: ReminderKind): Draft {
  return {
    reminder_id: newId(),
    enabled: kind !== "off_work",
    local_time: kind === "water" ? "10:30" : kind === "off_work" ? "18:00" : "15:30",
    repeat_rule: kind === "off_work" ? "weekdays" : "daily",
    dnd: false,
    dnd_start: "22:00",
    dnd_end: "08:00",
    timezone: LOCAL_ZONE,
    snooze_minutes: DEFAULT_SNOOZE_MINUTES,
    snooze_max: DEFAULT_SNOOZE_MAX,
  };
}

function draftFromConfig(config: ReminderConfig): Draft {
  return {
    reminder_id: config.reminder_id,
    enabled: config.enabled,
    local_time: config.local_time,
    repeat_rule: config.repeat_rule,
    dnd: Boolean(config.quiet_hours_start && config.quiet_hours_end),
    dnd_start: config.quiet_hours_start ?? "22:00",
    dnd_end: config.quiet_hours_end ?? "08:00",
    timezone: config.timezone ?? LOCAL_ZONE,
    snooze_minutes: config.snooze_minutes ?? DEFAULT_SNOOZE_MINUTES,
    snooze_max: config.snooze_max ?? DEFAULT_SNOOZE_MAX,
  };
}

function toConfig(draft: Draft, kind: ReminderKind): ReminderConfig {
  return {
    reminder_id: draft.reminder_id,
    kind,
    local_time: draft.local_time,
    repeat_rule: draft.repeat_rule,
    enabled: draft.enabled,
    updated_at: Math.floor(Date.now() / 1000),
    snooze_minutes: draft.snooze_minutes,
    snooze_max: draft.snooze_max,
    ...(draft.timezone ? { timezone: draft.timezone } : {}),
    ...(draft.dnd ? { quiet_hours_start: draft.dnd_start, quiet_hours_end: draft.dnd_end } : {}),
  };
}

export function RemindersPanel({ api, accountId }: Props) {
  const [drafts, setDrafts] = useState<Record<ReminderKind, Draft>>({
    water: defaultDraft("water"),
    off_work: defaultDraft("off_work"),
    stand_up: defaultDraft("stand_up"),
  });
  const [active, setActive] = useState<ActiveReminder | null>(() => loadActiveReminder(accountId));
  const [now, setNow] = useState(() => new Date());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<ReminderKind | "">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    void loadReminders(accountId, true)
      .then((configs) => {
        if (disposed) return;
        const next = { ...drafts };
        for (const config of configs) {
          if (REMINDER_KINDS.includes(config.kind)) {
            next[config.kind] = draftFromConfig(config);
          }
        }
        setDrafts(next);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    setActive(loadActiveReminder(accountId));
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const refreshActive = () => setActive(loadActiveReminder(accountId));
    window.addEventListener(REMINDER_FIRED_EVENT, refreshActive);
    window.addEventListener(REMINDER_CLEARED_EVENT, refreshActive);
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key.includes("active-reminder")) refreshActive();
    };
    window.addEventListener("storage", onStorage);
    let unlisten: (() => void) | null = null;
    if (isTauri()) {
      void listen(REMINDER_FIRED_EVENT, refreshActive)
        .then((stop) => {
          unlisten = stop;
        })
        .catch(() => undefined);
      void listen(REMINDER_CLEARED_EVENT, refreshActive).catch(() => undefined);
    }
    return () => {
      window.removeEventListener(REMINDER_FIRED_EVENT, refreshActive);
      window.removeEventListener(REMINDER_CLEARED_EVENT, refreshActive);
      window.removeEventListener("storage", onStorage);
      unlisten?.();
    };
  }, [accountId]);

  const dndFlags = useMemo(() => {
    const result: Record<ReminderKind, boolean> = { water: false, off_work: false, stand_up: false };
    for (const kind of REMINDER_KINDS) {
      const draft = drafts[kind];
      if (!draft.dnd || !isValidTime(draft.dnd_start) || !isValidTime(draft.dnd_end)) continue;
      const clock = localClock(now, draft.timezone);
      result[kind] = isWithinDnd(draft.dnd_start, draft.dnd_end, clock.minutes);
    }
    return result;
  }, [drafts, now]);

  const updateDraft = (kind: ReminderKind, patch: Partial<Draft>) => {
    setDrafts((current) => ({ ...current, [kind]: { ...current[kind], ...patch } }));
    setError("");
  };

  const validate = (draft: Draft): string | null => {
    if (!isValidTime(draft.local_time)) return "时间需要是 HH:MM";
    if (draft.dnd) {
      if (!isValidTime(draft.dnd_start) || !isValidTime(draft.dnd_end)) return "免打扰起止需要是 HH:MM";
      if (draft.dnd_start === draft.dnd_end) return "免打扰起止不能相同";
    }
    if (draft.timezone && !isValidTimezone(draft.timezone)) return "时区不是合法的 IANA 名";
    return null;
  };

  const save = async (kind: ReminderKind) => {
    const draft = drafts[kind];
    const reason = validate(draft);
    if (reason) {
      setError(reason);
      return;
    }
    setBusy(kind);
    setError("");
    setNotice("");
    try {
      const config = toConfig(draft, kind);
      const saved = await api.putReminder(config);
      setDrafts((current) => ({ ...current, [kind]: draftFromConfig(saved) }));
      resumeReminders(accountId);
      await refreshReminderRuntime();
      setNotice(`${REMINDER_LABELS[kind].title}已保存`);
    } catch (err) {
      setError(err instanceof RelationApiError ? `${err.message}（${err.code}）` : String(err));
    } finally {
      setBusy("");
    }
  };

  const remove = async (kind: ReminderKind) => {
    setBusy(kind);
    setError("");
    try {
      await api.deleteReminder(drafts[kind].reminder_id);
      const next = defaultDraft(kind);
      setDrafts((current) => ({ ...current, [kind]: next }));
      await refreshReminderRuntime();
      setNotice(`${REMINDER_LABELS[kind].title}已删除`);
    } catch (err) {
      setError(err instanceof RelationApiError ? `${err.message}（${err.code}）` : String(err));
    } finally {
      setBusy("");
    }
  };

  const snooze = (minutes: 5 | 10 | 15) => {
    const result = snoozeActive(minutes);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    setActive(null);
    setNotice(`已贪睡 ${minutes} 分钟，剩余 ${result.remaining} 次`);
  };

  const pauseAll = () => {
    pauseReminders(accountId, "manual");
    setActive(null);
    setNotice("提醒已暂停；保存任意一条即可恢复");
  };

  const activeMeta = active ? REMINDER_LABELS[active.kind] : null;
  const activeRemaining = active ? Math.max(0, snoozeLimit(active.config) - active.count) : 0;

  return (
    <div className="relation__card reminders">
      <div className="relation__card-head reminders__head">
        <h3>
          <Bell size={16} strokeWidth={2} aria-hidden="true" />
          提醒
        </h3>
        <span className="reminders__hint">只在本机响，不上传聊天/通知内容</span>
      </div>

      {active && activeMeta && (
        <div className="reminders__active" role="status">
          <BellRing size={16} strokeWidth={2} aria-hidden="true" />
          <div className="reminders__active-text">
            <strong>{activeMeta.title}</strong>
            <span>{activeMeta.body}</span>
          </div>
          <div className="reminders__snooze" aria-label="贪睡">
            {([5, 10, 15] as const).map((minutes) => (
              <button
                key={minutes}
                type="button"
                disabled={activeRemaining <= 0}
                onClick={() => snooze(minutes)}
              >
                {minutes} 分钟
              </button>
            ))}
          </div>
          <button type="button" className="reminders__link" onClick={() => { dismissActive(); setActive(null); }}>
            完成
          </button>
        </div>
      )}

      {loading ? (
        <p className="relation__hint">正在读取提醒配置…</p>
      ) : (
        <div className="reminders__rows">
          {REMINDER_KINDS.map((kind) => {
            const draft = drafts[kind];
            const meta = REMINDER_LABELS[kind];
            return (
              <div className={`reminders__row${draft.enabled ? "" : " is-off"}`} key={kind}>
                <div className="reminders__kind">
                  <label className="reminders__switch">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(event) => updateDraft(kind, { enabled: event.currentTarget.checked })}
                    />
                    <span>{meta.title}</span>
                  </label>
                  <span className="reminders__kind-hint">{meta.hint}</span>
                  <span className={`reminders__dnd-flag${dndFlags[kind] ? " is-on" : ""}`}>
                    <Moon size={12} strokeWidth={2} aria-hidden="true" />
                    {dndFlags[kind] ? "免打扰中" : "未在免打扰"}
                  </span>
                </div>

                <div className="reminders__grid">
                  <label className="relation__field reminders__field">
                    <span>
                      <Clock size={12} strokeWidth={2} aria-hidden="true" /> 时间
                    </span>
                    <input
                      type="time"
                      value={draft.local_time}
                      onChange={(event) => updateDraft(kind, { local_time: event.currentTarget.value })}
                    />
                  </label>
                  <label className="relation__field reminders__field">
                    <span>重复</span>
                    <select
                      value={draft.repeat_rule}
                      onChange={(event) =>
                        updateDraft(kind, { repeat_rule: event.currentTarget.value as ReminderRepeatRule })
                      }
                    >
                      <option value="daily">每天</option>
                      <option value="weekdays">工作日</option>
                    </select>
                  </label>
                  <label className="relation__field reminders__field">
                    <span>时区</span>
                    <input
                      value={draft.timezone}
                      spellCheck={false}
                      placeholder="Asia/Shanghai"
                      onChange={(event) => updateDraft(kind, { timezone: event.currentTarget.value })}
                    />
                  </label>
                  <label className="relation__field reminders__field">
                    <span>贪睡</span>
                    <select
                      value={draft.snooze_minutes}
                      onChange={(event) => updateDraft(kind, { snooze_minutes: Number(event.currentTarget.value) })}
                    >
                      {[5, 10, 15].map((minutes) => (
                        <option key={minutes} value={minutes}>
                          {minutes} 分钟
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="relation__field reminders__field">
                    <span>最多贪睡</span>
                    <select
                      value={draft.snooze_max}
                      onChange={(event) => updateDraft(kind, { snooze_max: Number(event.currentTarget.value) })}
                    >
                      {[0, 1, 2, 3].map((value) => (
                        <option key={value} value={value}>
                          {value} 次
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="reminders__dnd">
                  <label className="reminders__switch reminders__switch--small">
                    <input
                      type="checkbox"
                      checked={draft.dnd}
                      onChange={(event) => updateDraft(kind, { dnd: event.currentTarget.checked })}
                    />
                    <span>免打扰</span>
                  </label>
                  {draft.dnd && (
                    <>
                      <input
                        type="time"
                        value={draft.dnd_start}
                        onChange={(event) => updateDraft(kind, { dnd_start: event.currentTarget.value })}
                      />
                      <span>到</span>
                      <input
                        type="time"
                        value={draft.dnd_end}
                        onChange={(event) => updateDraft(kind, { dnd_end: event.currentTarget.value })}
                      />
                    </>
                  )}
                </div>

                <div className="reminders__actions">
                  <button type="button" className="relation__primary" disabled={busy === kind} onClick={() => void save(kind)}>
                    {busy === kind ? "保存中…" : "保存"}
                  </button>
                  <button type="button" className="reminders__link reminders__delete" disabled={busy === kind} onClick={() => void remove(kind)}>
                    <Trash2 size={13} strokeWidth={2} aria-hidden="true" /> 删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="reminders__foot">
        <button type="button" className="reminders__link" onClick={pauseAll}>
          暂停全部提醒
        </button>
        <span>到点会弹出小狗气泡；贪睡按钮只在应用内可点。</span>
      </div>

      {error && <p className="relation__error" role="alert">{error}</p>}
      {notice && <p className="relation__notice" role="status">{notice}</p>}
    </div>
  );
}
