// M3 应用内提醒调度器：由 main.tsx 在应用启动时拉起，不依赖插件窗口是否打开。
//
// 职责：
//  - 从 /v1/reminders 拉本人配置并缓存到 localStorage；
//  - 每 30 秒按本地时间/时区检查一次，DND 内跳过；
//  - 到点用现有 show_pet_bubble 显示应用内气泡，并广播 maltese-reminder-fired；
//  - 贪睡队列持久化，跨天/周几由 reminders.ts 纯函数处理；
//  - 登出/解绑时由插件调用 pause / clear，调度立即停。

import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { RelationApi, loadBaseUrl, loadSession, saveSession } from "./api";
import {
  REMINDER_LABELS,
  canSnooze,
  dueNow,
  fireKey,
  nextSnoozeDue,
  type ReminderConfig,
  type SnoozeState,
} from "./reminders";

const CACHE_PREFIX = "maltese-relation:reminders:";
const STATE_PREFIX = "maltese-relation:reminder-state:";
const ACTIVE_PREFIX = "maltese-relation:active-reminder:";
const PAUSED_PREFIX = "maltese-relation:reminders-paused:";

const CACHE_TTL_MS = 10 * 60_000;
const TICK_MS = 30_000;

export const REMINDERS_REFRESH_EVENT = "maltese-reminders-refresh";
export const REMINDER_FIRED_EVENT = "maltese-reminder-fired";
export const REMINDER_CLEARED_EVENT = "maltese-reminder-cleared";

interface ReminderCache {
  fetched_at: number;
  configs: ReminderConfig[];
}

interface ReminderRuntimeState {
  last_fired: Record<string, string>;
  snoozes: Record<string, SnoozeState>;
}

export interface ActiveReminder {
  reminder_id: string;
  kind: ReminderConfig["kind"];
  fired_at: number;
  /** 已贪睡次数；0 表示第一次响。 */
  count: number;
  config: ReminderConfig;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 写不进去就只影响本机恢复，不影响已响提醒。
  }
}

function removeKey(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 忽略。
  }
}

function accountId(): string | null {
  return loadSession()?.account_id ?? null;
}

function cacheKey(id: string): string {
  return `${CACHE_PREFIX}${id}`;
}
function stateKey(id: string): string {
  return `${STATE_PREFIX}${id}`;
}
function activeKey(id: string): string {
  return `${ACTIVE_PREFIX}${id}`;
}
function pausedKey(id: string): string {
  return `${PAUSED_PREFIX}${id}`;
}

function loadCache(id: string): ReminderCache | null {
  return readJson<ReminderCache>(cacheKey(id));
}

export function loadActiveReminder(id: string): ActiveReminder | null {
  return readJson<ActiveReminder>(activeKey(id));
}

function loadState(id: string): ReminderRuntimeState {
  return readJson<ReminderRuntimeState>(stateKey(id)) ?? { last_fired: {}, snoozes: {} };
}

function saveState(id: string, state: ReminderRuntimeState): void {
  writeJson(stateKey(id), state);
}

function broadcast(name: string, payload: unknown): void {
  if (isTauri()) void emit(name, payload).catch(() => undefined);
  window.dispatchEvent(new CustomEvent(name, { detail: payload }));
}

/** 拉取配置并写缓存；返回最新配置（失败时退回缓存）。 */
export async function loadReminders(id: string, force = false): Promise<ReminderConfig[]> {
  const cached = loadCache(id);
  if (!force && cached && Date.now() - cached.fetched_at < CACHE_TTL_MS) {
    return cached.configs;
  }
  const session = loadSession();
  if (!session || session.account_id !== id) return cached?.configs ?? [];
  try {
    const api = new RelationApi(loadBaseUrl(), session, (next) => saveSession(next));
    const configs = await api.listReminders();
    writeJson(cacheKey(id), { fetched_at: Date.now(), configs });
    return configs;
  } catch {
    return cached?.configs ?? [];
  }
}

function showBubble(config: ReminderConfig): void {
  const label = REMINDER_LABELS[config.kind];
  if (!label) return;
  if (!isTauri()) return;
  void invoke("show_pet_bubble", {
    mode: "cloud",
    title: label.title,
    body: label.body,
    ttlMs: 15_000,
    image: null,
    bubbleKind: "system",
    todoTitle: null,
    currentPage: null,
  }).catch(() => undefined);
}

function fireReminder(id: string, config: ReminderConfig, count: number): void {
  const active: ActiveReminder = {
    reminder_id: config.reminder_id,
    kind: config.kind,
    fired_at: Date.now(),
    count,
    config,
  };
  writeJson(activeKey(id), active);
  showBubble(config);
  broadcast(REMINDER_FIRED_EVENT, active);
}

let started = false;
let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const id = accountId();
    if (!id) return;
    if (readJson<{ reason?: string }>(pausedKey(id))) return;

    const configs = await loadReminders(id);
    if (configs.length === 0) return;

    const state = loadState(id);
    const now = new Date();
    const nowMs = now.getTime();
    const byId = new Map(configs.map((config) => [config.reminder_id, config]));

    const active = loadActiveReminder(id);
    if (active && nowMs - active.fired_at > 30 * 60_000) {
      removeKey(activeKey(id));
      broadcast(REMINDER_CLEARED_EVENT, { reminder_id: active.reminder_id });
    }

    for (const [reminderId, snooze] of Object.entries(state.snoozes)) {
      if (snooze.due_at > nowMs) continue;
      const config = byId.get(reminderId);
      delete state.snoozes[reminderId];
      if (!config || !config.enabled) continue;
      fireReminder(id, config, snooze.count);
    }

    for (const config of dueNow(configs, now, state.last_fired)) {
      if (!config.enabled) continue;
      fireReminder(id, config, 0);
      state.last_fired[config.reminder_id] = fireKey(config, now);
    }

    saveState(id, state);
  } finally {
    ticking = false;
  }
}

/** 应用启动时调用一次；重复调用无副作用。 */
export function startReminderRuntime(): void {
  if (started) return;
  started = true;

  window.addEventListener("storage", (event) => {
    if (!event.key || event.key.startsWith(CACHE_PREFIX) || event.key.startsWith(PAUSED_PREFIX)) {
      void tick();
    }
  });
  window.addEventListener(REMINDERS_REFRESH_EVENT, () => {
    void tick();
  });

  if (isTauri()) {
    void listen(REMINDERS_REFRESH_EVENT, () => {
      void tick();
    }).catch(() => undefined);
  }

  window.setInterval(() => {
    void tick();
  }, TICK_MS);
  window.setTimeout(() => {
    void tick();
  }, 1_000);
}

/** 面板保存/删除后调用：立即重拉并检查一次。 */
export async function refreshReminderRuntime(): Promise<void> {
  const id = accountId();
  if (!id) return;
  await loadReminders(id, true);
  broadcast(REMINDERS_REFRESH_EVENT, { account_id: id });
}

/** 贪睡当前提醒；返回剩余可贪睡次数，或失败原因。 */
export function snoozeActive(minutes: 5 | 10 | 15): { ok: true; remaining: number } | { ok: false; reason: string } {
  const id = accountId();
  if (!id) return { ok: false, reason: "本机没有登录信息" };
  const active = loadActiveReminder(id);
  if (!active) return { ok: false, reason: "当前没有正在响的提醒" };
  if (!canSnooze(active.config, active.count)) {
    return { ok: false, reason: "这条提醒已达到最大贪睡次数" };
  }
  const state = loadState(id);
  state.snoozes[active.reminder_id] = {
    due_at: nextSnoozeDue(Date.now(), minutes),
    count: active.count + 1,
  };
  saveState(id, state);
  removeKey(activeKey(id));
  broadcast(REMINDER_CLEARED_EVENT, { reminder_id: active.reminder_id });
  return { ok: true, remaining: (active.config.snooze_max ?? 3) - (active.count + 1) };
}

export function dismissActive(): void {
  const id = accountId();
  if (!id) return;
  const active = loadActiveReminder(id);
  removeKey(activeKey(id));
  broadcast(REMINDER_CLEARED_EVENT, { reminder_id: active?.reminder_id ?? null });
}

/** 关系解绑/登出：立即停用本账号调度并清掉正在响的提醒。 */
export function pauseReminders(accountIdValue: string, reason = "relation_ended"): void {
  writeJson(pausedKey(accountIdValue), { reason, at: Date.now() });
  removeKey(activeKey(accountIdValue));
  broadcast(REMINDER_CLEARED_EVENT, { reminder_id: null });
}

export function resumeReminders(accountIdValue: string): void {
  removeKey(pausedKey(accountIdValue));
  void tick();
}

export function clearReminderData(accountIdValue: string): void {
  removeKey(cacheKey(accountIdValue));
  removeKey(stateKey(accountIdValue));
  removeKey(activeKey(accountIdValue));
  removeKey(pausedKey(accountIdValue));
}
