/**
 * T-15：把 Orca 里「需要用户关注」的消息接到 T-34 的桌宠气泡队列。
 *
 * 这一层只做三件事：
 * 1. 把 Rust `orca_notifications` 的返回值归一化成稳定的小结构；
 * 2. 用稳定 id 记「已提醒」，跨刷新/重启去重；
 * 3. 轮询并按顺序把新消息交给串行气泡队列。
 *
 * 它不直接碰 Tauri 窗口，也不读 Orca 文本做 hash：所有去重都靠 Orca 提供的
 * item uid / question eventId / agent session id，避免同一句话改标点就重弹。
 */

export type OrcaNoticeKind = "approval" | "question" | "task_done" | "task_failed";
export type OrcaNoticePriority = "high" | "normal";

export interface OrcaBubbleNotice {
  id: string;
  kind: OrcaNoticeKind;
  title: string;
  body: string;
  priority: OrcaNoticePriority;
  botName: string | null;
  chatId: string | null;
  chatTitle: string | null;
  orcaSessionId: string | null;
  worktreeId: string | null;
  state: string | null;
  updatedAt: number | null;
}

export interface OrcaNotificationsFeed {
  health: { status: string; message?: string };
  notices: OrcaBubbleNotice[];
  /** agent list 是否成功；失败时不要把「没有任务通知」误当历史基线。 */
  agentLoaded: boolean;
  fetchedAt: number;
  errors: string[];
}

export interface OrcaBubbleClickPayload {
  id?: string;
  kind?: OrcaNoticeKind;
  chatId?: string | null;
  botName?: string | null;
  orcaSessionId?: string | null;
}

type UnknownRecord = Record<string, unknown>;

function recordOf(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nullableText(value: unknown): string | null {
  const text = textOf(value);
  return text ? text : null;
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function kindOf(value: unknown): OrcaNoticeKind | null {
  switch (value) {
    case "approval":
    case "question":
    case "task_done":
    case "task_failed":
      return value;
    default:
      return null;
  }
}

function priorityOf(value: unknown): OrcaNoticePriority {
  return value === "high" ? "high" : "normal";
}

function truncateText(value: string, limit: number): string {
  const text = value.trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function normalizeNotice(value: unknown): OrcaBubbleNotice | null {
  const raw = recordOf(value);
  const id = textOf(raw.id);
  const kind = kindOf(raw.kind);
  if (!id || !kind) return null;
  const title = truncateText(textOf(raw.title) || "Orca 消息", 120);
  const body = truncateText(textOf(raw.body), 240);
  return {
    id,
    kind,
    title,
    body,
    priority: priorityOf(raw.priority),
    botName: nullableText(raw.botName),
    chatId: nullableText(raw.chatId),
    chatTitle: nullableText(raw.chatTitle),
    orcaSessionId: nullableText(raw.orcaSessionId),
    worktreeId: nullableText(raw.worktreeId),
    state: nullableText(raw.state),
    updatedAt: numberOrNull(raw.updatedAt),
  };
}

export function normalizeOrcaNotifications(value: unknown): OrcaNotificationsFeed {
  const raw = recordOf(value);
  const health = recordOf(raw.health);
  const notices = Array.isArray(raw.notices)
    ? raw.notices.map(normalizeNotice).filter((notice): notice is OrcaBubbleNotice => notice !== null)
    : [];
  return {
    health: {
      status: textOf(health.status) || "error",
      message: textOf(health.message),
    },
    notices,
    agentLoaded: raw.agentLoaded === true,
    fetchedAt: numberOrNull(raw.fetchedAt) ?? Date.now(),
    errors: Array.isArray(raw.errors)
      ? raw.errors.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface StoredTrackerState {
  v: 1;
  seen: string[];
  taskBaseline: boolean;
}

const STORAGE_KEY = "maltese-orca-bubble-state-v1";
const MAX_SEEN_IDS = 500;

function isTaskNotice(notice: OrcaBubbleNotice): boolean {
  return notice.kind === "task_done" || notice.kind === "task_failed";
}

/**
 * 只负责「哪些消息已经提醒过/已读」。
 * - 第一次成功读取时，把所有已经结束的 agent 任务记为基线，避免一启动就补播历史完成。
 * - 待审批/待回复不设基线：它们本来就是当前需要主人处理的，第一次看到就应提醒。
 * - 同一条消息先记 seen 再入队；重连/刷新/重启只读同一份 localStorage。
 */
export class OrcaBubbleTracker {
  private seen: Set<string>;
  private readonly order: string[];
  private taskBaseline: boolean;
  private readonly storage: KeyValueStorage | null;

  constructor(storage: KeyValueStorage | null = null) {
    this.storage = storage;
    const loaded = this.load();
    this.seen = new Set(loaded.seen);
    this.order = loaded.seen.slice();
    this.taskBaseline = loaded.taskBaseline;
  }

  private load(): StoredTrackerState {
    if (!this.storage) return { v: 1, seen: [], taskBaseline: false };
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return { v: 1, seen: [], taskBaseline: false };
      const parsed = JSON.parse(raw) as Partial<StoredTrackerState>;
      return {
        v: 1,
        seen: Array.isArray(parsed.seen)
          ? parsed.seen.filter((entry): entry is string => typeof entry === "string")
          : [],
        taskBaseline: parsed.taskBaseline === true,
      };
    } catch {
      return { v: 1, seen: [], taskBaseline: false };
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(
        STORAGE_KEY,
        JSON.stringify({ v: 1, seen: this.order, taskBaseline: this.taskBaseline } satisfies StoredTrackerState),
      );
    } catch {
      // localStorage 满了/被禁用时不阻塞气泡；内存里的去重仍然有效。
    }
  }

  private add(id: string): void {
    if (!id || this.seen.has(id)) return;
    this.seen.add(id);
    this.order.push(id);
    while (this.order.length > MAX_SEEN_IDS) {
      const oldest = this.order.shift();
      if (oldest) this.seen.delete(oldest);
    }
  }

  /** 返回本次需要新弹的通知；会同时把它们记为已提醒。 */
  takeNew(notices: OrcaBubbleNotice[], options: { taskDataLoaded?: boolean } = {}): OrcaBubbleNotice[] {
    if (!this.taskBaseline && options.taskDataLoaded) {
      // 第一次成功拿到完整 agent 列表时，历史 done/error 不补播。
      for (const notice of notices) {
        if (isTaskNotice(notice)) this.add(notice.id);
      }
      this.taskBaseline = true;
    }
    const fresh: OrcaBubbleNotice[] = [];
    for (const notice of notices) {
      if (this.seen.has(notice.id)) continue;
      this.add(notice.id);
      fresh.push(notice);
    }
    this.persist();
    return fresh;
  }

  /** 用户点开气泡后调用；即使没有成功打开 Orca，也不再重复提醒。 */
  markRead(id: string): void {
    if (!id) return;
    this.add(id);
    this.persist();
  }

  hasSeen(id: string): boolean {
    return this.seen.has(id);
  }

  isTaskBaselineDone(): boolean {
    return this.taskBaseline;
  }
}

export interface OrcaBubbleWatcherOptions {
  fetch: () => Promise<OrcaNotificationsFeed>;
  enqueue: (notice: OrcaBubbleNotice) => void;
  /** 投递前的开关过滤；被过滤的通知仍由 tracker 记为 seen，不补播。 */
  filter?: (notice: OrcaBubbleNotice) => boolean;
  storage?: KeyValueStorage | null;
  intervalMs?: number;
  /** 测试/诊断用：上一次轮询是否仍在进行。 */
  onTick?: (result: { ok: boolean; fresh: number; skipped: boolean }) => void;
}

const DEFAULT_INTERVAL_MS = 30_000;

/**
 * 轮询 Orca 通知源并串行投递。健康状态不是 ok 时静默跳过，不弹错误气泡；
 * 上一次 fetch 未结束时不会叠加下一次，避免 Orca CLI 被并发压垮。
 */
export class OrcaBubbleWatcher {
  private readonly fetchFeed: () => Promise<OrcaNotificationsFeed>;
  private readonly enqueue: (notice: OrcaBubbleNotice) => void;
  private readonly filter?: (notice: OrcaBubbleNotice) => boolean;
  private readonly tracker: OrcaBubbleTracker;
  private readonly intervalMs: number;
  private readonly onTick?: OrcaBubbleWatcherOptions["onTick"];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(options: OrcaBubbleWatcherOptions) {
    this.fetchFeed = options.fetch;
    this.enqueue = options.enqueue;
    this.filter = options.filter;
    this.tracker = new OrcaBubbleTracker(options.storage ?? null);
    this.intervalMs = Math.max(5_000, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.onTick = options.onTick;
  }

  getTracker(): OrcaBubbleTracker {
    return this.tracker;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tickOnce();
    this.timer = setInterval(() => void this.tickOnce(), this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单次轮询；测试可直接调用，不依赖真实 timer。 */
  async tickOnce(): Promise<void> {
    if (this.stopped || this.inFlight) {
      this.onTick?.({ ok: false, fresh: 0, skipped: true });
      return;
    }
    this.inFlight = true;
    try {
      const feed = await this.fetchFeed();
      if (feed.health.status !== "ok") {
        this.onTick?.({ ok: false, fresh: 0, skipped: false });
        return;
      }
      const fresh = this.tracker.takeNew(feed.notices, {
        taskDataLoaded: feed.agentLoaded,
      });
      for (const notice of fresh) {
        if (this.filter && !this.filter(notice)) continue;
        this.enqueue(notice);
      }
      this.onTick?.({ ok: true, fresh: fresh.length, skipped: false });
    } catch {
      // Orca 未运行 / CLI 不可用 / 读取失败：静默降级，不弹错误、不刷日志。
      this.onTick?.({ ok: false, fresh: 0, skipped: false });
    } finally {
      this.inFlight = false;
    }
  }
}

export function createOrcaBubbleWatcher(options: OrcaBubbleWatcherOptions): OrcaBubbleWatcher {
  return new OrcaBubbleWatcher(options);
}
