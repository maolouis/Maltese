/**
 * T-34：桌宠云朵气泡串行队列（与 React 无关，可在 Node 单测里完整驱动）。
 *
 * 设计要点（详见 docs/t34-bubble-queue-design.md）：
 * - 严格串行：同一时刻只展示 1 条气泡；上一条 TTL 结束/被显式关闭后才开始下一条。
 * - 绝不覆盖：所有普通气泡先入队，后到的触发只能排队，不能替换正在展示的气泡。
 * - 聊天流式：同一 streamId 的 delta 原地更新一条气泡的正文并刷新 TTL，不会把每个
 *   delta 都当成新气泡；流结束的最终文本仍落回同一条气泡。
 * - 高优先级：high 默认插到「待播队头」；带 `interrupt` 时才会打断当前普通气泡，
 *   被打断的普通气泡按剩余 TTL 回队重播，绝不被吞掉。
 * - 门控：面板展开/手动缩边时普通气泡延后而不是丢弃；`bubbleOn=false` 是用户明确
 *   关闭，普通气泡记为 dropped（不排队），`force` 提示仍可展示。
 * - 扩展点：队列项可携带 `action`（kind / payload / onClick），T-15 的 Orca 审批气泡
 *   可复用 `priority: "high"` + `action`，不破坏 T-25 原生气泡「先量高再落位」握手。
 *
 * 诊断日志统一带 `trigger` / `source` / `mode` / `tucked` / `bubbleOn` 五个字段，
 * 便于按 localStorage 里的取证记录复盘「为什么这次没弹」。
 */

export type BubblePriority = "high" | "normal";
export type BubbleKind = "pet" | "system";
export type BubbleMode = "collapsed" | "expanded" | string;

/** 原生气泡窗 TTL：只对云朵生效；显式 TTL 优先，缺省才回落到设置默认值。 */
export function nativeBubbleTtl(
  mode: "hover" | "cloud",
  ttlMs: number | undefined,
  fallbackMs: number,
): number | null {
  return mode === "cloud" ? Math.max(400, ttlMs ?? fallbackMs) : null;
}

/** 点击动作元数据：T-15 审批气泡等后续场景可直接复用。 */
export interface BubbleAction {
  kind: string;
  /** 可点击按钮的稳定 id（例如 approve / decline）。 */
  id?: string;
  /** 可点击按钮文案；带 label 的动作会在 PetBubble 气泡窗里渲染成按钮。 */
  label?: string;
  payload?: Record<string, unknown>;
  style?: "primary" | "secondary";
  onClick?: () => void;
}

export interface BubbleRequest {
  title?: string;
  body: string;
  image?: string;
  bubbleKind?: BubbleKind;
  priority?: BubblePriority;
  /** 产生气泡的业务来源，例如 proactive-chat / qq-mail / video-comment。 */
  source?: string;
  /** 本次触发点，例如 chat-stream-first / enqueue / ttl-expire。 */
  trigger?: string;
  /** 覆盖默认 TTL；不传则读取设置里的 bubbleDurationMs。 */
  ttlMs?: number;
  /** 聊天回复流 id；同一个 id 的增量只更新同一条气泡。 */
  streamId?: string;
  /** 绕过 bubbleOn / 手动缩边门控（功能反馈类提示用）。 */
  force?: boolean;
  /** 仅对 high 生效：打断当前普通气泡并把它放回队列。 */
  interrupt?: boolean;
  action?: BubbleAction;
  /** T-62：确认/取消按钮数组；原样透传给 PetBubble 渲染，由气泡窗执行点击命令。 */
  actions?: BubbleAction[];
  /** T-62：sticky 气泡不因面板展开/手动缩边被消费，也不被高优先级抢占，只等用户/到期关闭。 */
  sticky?: boolean;
  /** T-62：绝对过期时间（epoch ms）；到点按 ttl-expire 结束并回调 onExpire。 */
  expiresAt?: number;
  /** T-62：TTL 到点收起时回调（例如提案过期 → 通知后端 decline，绝不提交）。 */
  onExpire?: () => void;
  /** T-62：非到期收起/丢弃时回调（原生关闭、外部 dismiss、禁用下拉掉等）。 */
  onDismiss?: (trigger: string) => void;
}

export interface BubbleItem {
  id: number;
  title: string;
  body: string;
  image?: string;
  bubbleKind: BubbleKind;
  priority: BubblePriority;
  source: string;
  trigger: string;
  ttlMs: number;
  streamId?: string;
  streamOpen: boolean;
  force: boolean;
  action?: BubbleAction;
  actions?: BubbleAction[];
  sticky: boolean;
  expiresAt?: number;
  onExpire?: () => void;
  onDismiss?: (trigger: string) => void;
  enqueuedAt: number;
  shownAt?: number;
  showCount: number;
  requeueCount: number;
  /** 被中断后回队时保留的剩余展示时长；undefined 表示用 ttlMs。 */
  remainingMs?: number;
}

export interface BubbleGateContext {
  mode: BubbleMode;
  tucked: boolean;
  /** 手动「让小狗睡觉」缩边；普通气泡延后，force 例外。 */
  manualTucked: boolean;
  bubbleOn: boolean;
  tauri: boolean;
}

export interface BubbleLogEntry {
  event: string;
  at: number;
  trigger: string;
  source: string;
  mode: BubbleMode;
  tucked: boolean;
  bubbleOn: boolean;
  queueLength: number;
  id?: number;
  priority?: BubblePriority;
  streamId?: string;
  detail?: string;
}

export type BubbleGateReason = "not-tauri" | "disabled" | "mode-expanded" | "tucked-manual";

export interface PetBubbleQueueDeps {
  /** 把一条气泡交给 UI（Tauri 下即 applyPetOverlay → show_pet_bubble）。 */
  show: (item: BubbleItem) => void;
  /** 立刻收起当前气泡（不会触发队列推进，由队列自己安排下一棒）。 */
  hide: () => void;
  /** 缩边时先悄悄把小狗露出来。 */
  reveal?: () => void;
  /** show_island_no_focus 之类的唤醒提示。 */
  wake?: () => void;
  log?: (entry: BubbleLogEntry) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
  /** 设置里的气泡时长；每次展示时读取，改设置立即生效。 */
  defaultTtlMs?: () => number;
  /** 两条气泡之间的过渡间隔，避免原生窗口 hide/show 打架。 */
  gapMs?: number;
  /** 当前气泡展示超过这个比例即视为「已看过」，面板打开/缩边时不再回队。 */
  minVisibleRatio?: number;
  /** 同一条气泡最多因中断回队几次，防止面板反复开关造成死循环。 */
  maxRequeuePerItem?: number;
  /** 流式更新渲染节流；0 表示每次 delta 都立即渲染（测试用）。 */
  renderIntervalMs?: number;
}

const DEFAULT_TTL_MS = 6_000;
const DEFAULT_GAP_MS = 60;
const DEFAULT_MIN_VISIBLE_RATIO = 0.6;
const DEFAULT_MAX_REQUEUE = 1;
const DEFAULT_RENDER_INTERVAL_MS = 80;

function normalizeBody(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 纯函数式串行队列；App 只负责提供 show/hide/reveal 三个副作用出口。 */
export class PetBubbleQueue {
  private readonly showFn: (item: BubbleItem) => void;
  private readonly hideFn: () => void;
  private readonly revealFn?: () => void;
  private readonly wakeFn?: () => void;
  private readonly logFn: (entry: BubbleLogEntry) => void;
  private readonly nowFn: () => number;
  private readonly setTimerFn: (callback: () => void, ms: number) => number;
  private readonly clearTimerFn: (handle: number) => void;
  private readonly defaultTtlFn: () => number;
  private readonly gapMs: number;
  private readonly minVisibleRatio: number;
  private readonly maxRequeue: number;
  private readonly renderIntervalMs: number;

  private pending: BubbleItem[] = [];
  private current: BubbleItem | null = null;
  private ctx: BubbleGateContext = {
    mode: "collapsed",
    tucked: false,
    manualTucked: false,
    bubbleOn: true,
    tauri: true,
  };
  private ttlTimer: number | null = null;
  private gapTimer: number | null = null;
  private renderTimer: number | null = null;
  private lastRenderAt = 0;
  private nextId = 1;
  private disposed = false;
  private waitReason: BubbleGateReason | null = null;

  constructor(deps: PetBubbleQueueDeps) {
    this.showFn = deps.show;
    this.hideFn = deps.hide;
    this.revealFn = deps.reveal;
    this.wakeFn = deps.wake;
    this.logFn = deps.log ?? (() => undefined);
    this.nowFn = deps.now ?? (() => Date.now());
    this.setTimerFn = deps.setTimer ?? ((callback, ms) => Number(setTimeout(callback, ms)));
    this.clearTimerFn = deps.clearTimer ?? ((handle) => clearTimeout(handle));
    this.defaultTtlFn = deps.defaultTtlMs ?? (() => DEFAULT_TTL_MS);
    this.gapMs = deps.gapMs ?? DEFAULT_GAP_MS;
    this.minVisibleRatio = deps.minVisibleRatio ?? DEFAULT_MIN_VISIBLE_RATIO;
    this.maxRequeue = deps.maxRequeuePerItem ?? DEFAULT_MAX_REQUEUE;
    this.renderIntervalMs = deps.renderIntervalMs ?? DEFAULT_RENDER_INTERVAL_MS;
  }

  /** 当前门控快照（App 在 mode / tucked / bubbleOn 变化时同步）。 */
  setContext(next: Partial<BubbleGateContext>): void {
    if (this.disposed) return;
    const before = this.ctx;
    this.ctx = { ...this.ctx, ...next };
    const changed =
      before.mode !== this.ctx.mode ||
      before.tucked !== this.ctx.tucked ||
      before.manualTucked !== this.ctx.manualTucked ||
      before.bubbleOn !== this.ctx.bubbleOn ||
      before.tauri !== this.ctx.tauri;
    if (!changed) return;
    this.log("context", this.current, "context", {
      detail: `mode=${this.ctx.mode} tucked=${this.ctx.tucked ? 1 : 0} manual=${this.ctx.manualTucked ? 1 : 0}`,
    });
    if (!this.ctx.bubbleOn) {
      // 用户关掉气泡后，普通气泡不再积压；force 提示保留。
      this.pending = this.pending.filter((item) => {
        if (item.force) return true;
        this.log("dropped", item, "bubble-on-off", { detail: "pending" });
        item.onDismiss?.("disabled");
        return false;
      });
    }
    if (this.current) {
      if (!this.ctx.bubbleOn && !this.current.force) {
        // 用户关掉气泡：当前这条普通气泡直接丢弃，不回队（否则重开后会突然补播）。
        const item = this.current;
        this.current = null;
        this.clearTtl();
        this.clearRenderTimer();
        this.hideFn();
        this.log("dropped", item, "bubble-on-off", { detail: "current" });
        item.onDismiss?.("disabled");
        this.scheduleGap();
      } else if (this.ctx.mode !== "collapsed") {
        this.suspend("mode-expanded");
      } else if (this.ctx.tucked && this.ctx.manualTucked && !this.current.force) {
        this.suspend("tucked-manual");
      }
    }
    // 门控放开后继续播；仍被拦住时 pump 自己会把队头留在队列里。
    if (this.isGateOpenForPending()) this.pump();
  }

  /** 入队一条气泡；返回队列项 id（被 bubbleOn 关闭丢弃时返回 -1）。 */
  enqueue(request: BubbleRequest): number {
    if (this.disposed) return -1;
    const source = request.source ?? "cloud";
    const trigger = request.trigger ?? "enqueue";
    const streamId = request.streamId;
    if (streamId) {
      const existing = this.findByStreamId(streamId);
      if (existing) {
        return this.updateItem(existing, request, trigger, source, "stream-upsert");
      }
    }
    const item = this.createItem(request, source, trigger);
    if (!this.ctx.tauri) {
      this.log("dropped", item, trigger, { detail: "not-tauri" });
      item.onDismiss?.("not-tauri");
      return -1;
    }
    if (!this.ctx.bubbleOn && !item.force) {
      // bubbleOn=false 是用户明确关闭：普通气泡不排队，避免重新打开时一次性倾泻。
      this.log("dropped", item, trigger, { detail: "bubble-on-off" });
      item.onDismiss?.("disabled");
      return -1;
    }
    if (item.priority === "high") {
      const index = this.highInsertIndex();
      this.pending.splice(index, 0, item);
    } else {
      this.pending.push(item);
    }
    this.log("enqueue", item, trigger, {
      detail: `priority=${item.priority} queue=${this.pending.length}`,
    });
    if (item.priority === "high" && request.interrupt) this.preemptFor(item);
    this.pump();
    return item.id;
  }

  /** 聊天流式增量：按 streamId 原地更新当前展示/队内气泡，绝不逐 delta 入队。 */
  streamDelta(
    streamId: string,
    body: string,
    options: { title?: string; image?: string; bubbleKind?: BubbleKind; trigger?: string; source?: string } = {},
  ): number {
    if (this.disposed) return -1;
    const trigger = options.trigger ?? "stream-delta";
    const existing = this.findByStreamId(streamId);
    if (!existing) {
      return this.enqueue({
        body,
        title: options.title,
        image: options.image,
        bubbleKind: options.bubbleKind,
        streamId,
        source: options.source ?? "chat-stream",
        trigger,
      });
    }
    const item = existing;
    item.body = normalizeBody(body) || item.body;
    if (options.title !== undefined) item.title = options.title;
    if (options.image !== undefined) item.image = options.image;
    if (options.bubbleKind) item.bubbleKind = options.bubbleKind;
    item.streamOpen = true;
    item.trigger = trigger;
    if (item === this.current) {
      this.restartTtl(item);
      this.requestRender(item);
    }
    this.log("stream-delta", item, trigger, { detail: `chars=${item.body.length}` });
    return item.id;
  }

  /** 流式结束：最终文本落到同一条气泡，并按完整 TTL 正常播完。 */
  streamEnd(
    streamId: string,
    finalBody: string,
    options: { title?: string; image?: string; bubbleKind?: BubbleKind; trigger?: string; source?: string } = {},
  ): number {
    if (this.disposed) return -1;
    const trigger = options.trigger ?? "stream-end";
    const existing = this.findByStreamId(streamId);
    if (!existing) {
      return this.enqueue({
        body: finalBody,
        title: options.title,
        image: options.image,
        bubbleKind: options.bubbleKind,
        streamId,
        source: options.source ?? "chat-stream",
        trigger,
      });
    }
    const item = existing;
    const text = normalizeBody(finalBody);
    if (text) item.body = text;
    if (options.title !== undefined) item.title = options.title;
    if (options.image !== undefined) item.image = options.image;
    if (options.bubbleKind) item.bubbleKind = options.bubbleKind;
    item.streamOpen = false;
    item.trigger = trigger;
    if (item === this.current) {
      this.flushRender(item);
      this.restartTtl(item);
    }
    this.log("stream-end", item, trigger, { detail: `chars=${item.body.length}` });
    return item.id;
  }

  /** 原生窗口自行关闭（PetBubble TTL 兜底 / 用户点关闭）：消费当前项并推进队列。 */
  notifyClosed(trigger = "native-close"): void {
    if (this.disposed) return;
    if (!this.current) return;
    const item = this.current;
    this.current = null;
    this.clearTtl();
    this.clearRenderTimer();
    this.log("hide", item, trigger, { detail: "consumed" });
    item.onDismiss?.(trigger);
    this.scheduleGap();
  }

  /** 外部主动收起（最小化、点小狗等）：先收起原生窗口，再把当前气泡视为已消费。 */
  dismiss(trigger = "dismiss"): void {
    if (this.disposed || !this.current) return;
    this.hideFn();
    this.notifyClosed(trigger);
  }

  /**
   * 用户已在气泡按钮/后端完成决定后的静默收起：只消费当前项并隐藏窗口，
   * 不再触发 onDismiss（避免把已确认的提案再当成关闭取消）。
   */
  dismissSilently(trigger = "decision"): void {
    if (this.disposed || !this.current) return;
    const item = this.current;
    this.current = null;
    this.clearTtl();
    this.clearRenderTimer();
    this.hideFn();
    this.log("hide", item, trigger, { detail: "consumed-silently" });
    this.scheduleGap();
  }

  /** 面板打开 / 缩边：未看完的气泡按剩余 TTL 回队，看完的消费。 */
  suspend(trigger = "suspend"): void {
    if (this.disposed || !this.current) return;
    const item = this.current;
    const now = this.nowFn();
    const elapsed = item.shownAt === undefined ? 0 : now - item.shownAt;
    const shownEnough = elapsed >= item.ttlMs * this.minVisibleRatio;
    const canRequeue = item.sticky || (!shownEnough && item.requeueCount < this.maxRequeue);
    this.current = null;
    this.clearTtl();
    this.clearRenderTimer();
    this.hideFn();
    if (canRequeue) {
      item.requeueCount += 1;
      if (item.expiresAt !== undefined) {
        item.remainingMs = Math.max(1, item.expiresAt - now);
      } else {
        item.remainingMs = Math.max(400, item.ttlMs - elapsed);
      }
      this.pending.unshift(item);
      this.log("suspend", item, trigger, {
        detail: `requeue remaining=${item.remainingMs}`,
      });
    } else {
      this.log("hide", item, trigger, {
        detail: shownEnough ? "consumed-after-visible" : "consumed-requeue-cap",
      });
      item.onDismiss?.(trigger);
    }
    this.scheduleGap();
  }

  /** 当前队列快照，仅用于诊断与单测。 */
  snapshot(): {
    currentId: number | null;
    currentBody: string;
    pending: Array<{ id: number; body: string; priority: BubblePriority; streamId?: string }>;
    waitReason: BubbleGateReason | null;
  } {
    return {
      currentId: this.current?.id ?? null,
      currentBody: this.current?.body ?? "",
      pending: this.pending.map((item) => ({
        id: item.id,
        body: item.body,
        priority: item.priority,
        streamId: item.streamId,
      })),
      waitReason: this.waitReason,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTtl();
    this.clearRenderTimer();
    if (this.gapTimer !== null) {
      this.clearTimerFn(this.gapTimer);
      this.gapTimer = null;
    }
    this.current = null;
    this.pending = [];
  }

  // -------------------------------------------------------------------------
  // 内部实现
  // -------------------------------------------------------------------------

  private createItem(request: BubbleRequest, source: string, trigger: string): BubbleItem {
    const now = this.nowFn();
    const remaining = request.expiresAt !== undefined ? Math.max(1, request.expiresAt - now) : undefined;
    // T-62 F1：带 expiresAt 且未显式传 ttlMs 时以剩余有效期为准，不能被默认 6s 气泡时长截断。
    const requestedTtl = request.ttlMs ?? (remaining ?? this.defaultTtlFn());
    const baseTtl = Math.max(400, requestedTtl);
    const ttl = remaining !== undefined
      ? Math.max(1, Math.min(baseTtl, remaining))
      : baseTtl;
    return {
      id: this.nextId++,
      title: request.title ?? "",
      body: normalizeBody(request.body),
      image: request.image,
      bubbleKind: request.bubbleKind ?? "system",
      priority: request.priority ?? "normal",
      source: request.source ?? source,
      trigger: request.trigger ?? trigger,
      ttlMs: ttl,
      streamId: request.streamId,
      streamOpen: Boolean(request.streamId),
      force: request.force === true,
      action: request.action,
      actions: request.actions,
      sticky: request.sticky === true,
      expiresAt: request.expiresAt,
      onExpire: request.onExpire,
      onDismiss: request.onDismiss,
      enqueuedAt: now,
      showCount: 0,
      requeueCount: 0,
    };
  }

  private updateItem(
    item: BubbleItem,
    request: BubbleRequest,
    trigger: string,
    source: string,
    event: string,
  ): number {
    item.title = request.title ?? item.title;
    if (normalizeBody(request.body)) item.body = request.body;
    if (request.image !== undefined) item.image = request.image;
    if (request.bubbleKind) item.bubbleKind = request.bubbleKind;
    if (request.action) item.action = request.action;
    item.source = request.source ?? item.source ?? source;
    item.trigger = trigger;
    item.streamOpen = true;
    if (item === this.current) {
      this.restartTtl(item);
      this.requestRender(item);
    }
    this.log(event, item, trigger, { detail: `chars=${item.body.length}` });
    return item.id;
  }

  private findByStreamId(streamId: string): BubbleItem | null {
    if (this.current?.streamId === streamId) return this.current;
    return this.pending.find((item) => item.streamId === streamId) ?? null;
  }

  private highInsertIndex(): number {
    let index = 0;
    while (index < this.pending.length && this.pending[index].priority === "high") {
      index += 1;
    }
    return index;
  }

  private preemptFor(high: BubbleItem): void {
    const current = this.current;
    if (!current || current.priority !== "normal") return;
    // T-62：sticky 确认气泡等用户点按钮/到期，不被高优先级抢占。
    if (current.sticky) return;
    // 同一条聊天流自己升级时才跳过打断，避免流式气泡把自己顶掉。
    if (high.streamId && current.streamId === high.streamId) return;
    const now = this.nowFn();
    const elapsed = current.shownAt === undefined ? 0 : now - current.shownAt;
    const shownEnough = elapsed >= current.ttlMs * this.minVisibleRatio;
    const canRequeue = !shownEnough && current.requeueCount < this.maxRequeue;
    this.current = null;
    this.clearTtl();
    this.clearRenderTimer();
    this.hideFn();
    if (canRequeue) {
      current.requeueCount += 1;
      current.remainingMs = Math.max(1_000, current.ttlMs - elapsed);
      const index = this.highInsertIndex();
      this.pending.splice(index, 0, current);
      this.log("preempt", current, "high-interrupt", {
        detail: `requeue remaining=${current.remainingMs} by=${high.id}`,
      });
    } else {
      this.log("preempt", current, "high-interrupt", { detail: "consumed" });
      current.onDismiss?.("preempted");
    }
    // 原生窗口先收起，留一个 gap 再展示高优先级，避免 hide/show 打架。
    this.scheduleGap();
  }

  private pump(): void {
    if (this.disposed || this.current || this.gapTimer !== null) return;
    while (this.pending.length > 0) {
      const item = this.pending.shift();
      if (!item) return;
      const block = this.gateBlock(item);
      if (block === "not-tauri" || block === "disabled") {
        this.log("dropped", item, item.trigger, { detail: block });
        item.onDismiss?.(block);
        continue;
      }
      if (item.expiresAt !== undefined && item.expiresAt <= this.nowFn()) {
        this.log("hide", item, "ttl-expire", { detail: "expired-before-show" });
        item.onExpire?.();
        continue;
      }
      if (block) {
        this.pending.unshift(item);
        this.setWaitReason(block, item);
        return;
      }
      this.setWaitReason(null, null);
      this.showItem(item);
      return;
    }
    this.setWaitReason(null, null);
  }

  private gateBlock(item: BubbleItem): BubbleGateReason | null {
    if (!this.ctx.tauri) return "not-tauri";
    if (!this.ctx.bubbleOn && !item.force) return "disabled";
    if (this.ctx.mode !== "collapsed") return "mode-expanded";
    if (this.ctx.tucked && this.ctx.manualTucked && !item.force) return "tucked-manual";
    return null;
  }

  private isGateOpenForPending(): boolean {
    if (!this.ctx.tauri || this.ctx.mode !== "collapsed") return false;
    const head = this.pending[0];
    if (!head) return false;
    if (!this.ctx.bubbleOn && !head.force) return false;
    if (this.ctx.tucked && this.ctx.manualTucked && !head.force) return false;
    return true;
  }

  private showItem(item: BubbleItem): void {
    const now = this.nowFn();
    this.current = item;
    item.shownAt = now;
    item.showCount += 1;
    let ttl = item.remainingMs ?? item.ttlMs;
    if (item.expiresAt !== undefined) {
      ttl = Math.min(ttl, item.expiresAt - now);
    }
    ttl = Math.max(1, ttl);
    item.remainingMs = undefined;
    if (this.ctx.tucked) this.revealFn?.();
    this.wakeFn?.();
    this.showFn(item);
    this.lastRenderAt = now;
    this.startTtl(item, ttl);
    this.log("show", item, item.trigger, {
      detail: `ttl=${ttl} showCount=${item.showCount} queue=${this.pending.length}`,
    });
  }

  private startTtl(item: BubbleItem, ttlMs: number): void {
    this.clearTtl();
    this.ttlTimer = this.setTimerFn(() => {
      this.ttlTimer = null;
      if (this.current?.id !== item.id) return;
      this.finish("ttl-expire");
    }, Math.max(1, ttlMs));
  }

  private restartTtl(item: BubbleItem): void {
    if (this.current?.id !== item.id) return;
    const remaining = item.expiresAt !== undefined
      ? Math.max(1, item.expiresAt - this.nowFn())
      : item.ttlMs;
    this.startTtl(item, remaining);
  }

  private finish(trigger: string): void {
    const item = this.current;
    if (!item) return;
    this.current = null;
    this.clearTtl();
    this.clearRenderTimer();
    this.hideFn();
    this.log("hide", item, trigger, { detail: "ttl-end" });
    item.onExpire?.();
    this.scheduleGap();
  }

  private scheduleGap(): void {
    if (this.gapTimer !== null) {
      this.clearTimerFn(this.gapTimer);
    }
    if (this.gapMs <= 0) {
      this.gapTimer = null;
      this.pump();
      return;
    }
    this.gapTimer = this.setTimerFn(() => {
      this.gapTimer = null;
      this.pump();
    }, this.gapMs);
  }

  private clearTtl(): void {
    if (this.ttlTimer !== null) {
      this.clearTimerFn(this.ttlTimer);
      this.ttlTimer = null;
    }
  }

  private clearRenderTimer(): void {
    if (this.renderTimer !== null) {
      this.clearTimerFn(this.renderTimer);
      this.renderTimer = null;
    }
  }

  private requestRender(item: BubbleItem): void {
    if (this.current?.id !== item.id) return;
    if (this.renderIntervalMs <= 0) {
      this.flushRender(item);
      return;
    }
    const now = this.nowFn();
    const elapsed = now - this.lastRenderAt;
    if (elapsed >= this.renderIntervalMs) {
      this.flushRender(item);
      return;
    }
    if (this.renderTimer !== null) return;
    this.renderTimer = this.setTimerFn(() => {
      this.renderTimer = null;
      if (this.current?.id !== item.id) return;
      this.flushRender(item);
    }, this.renderIntervalMs - elapsed);
  }

  private flushRender(item: BubbleItem): void {
    if (this.current?.id !== item.id) return;
    if (this.renderTimer !== null) {
      this.clearTimerFn(this.renderTimer);
      this.renderTimer = null;
    }
    this.lastRenderAt = this.nowFn();
    this.showFn(item);
  }

  private setWaitReason(reason: BubbleGateReason | null, item: BubbleItem | null): void {
    if (this.waitReason === reason) return;
    this.waitReason = reason;
    if (reason) {
      this.log("deferred", item, item?.trigger ?? "gate", { detail: reason });
    }
  }

  private log(
    event: string,
    item: BubbleItem | null,
    trigger: string,
    extra: { detail?: string } = {},
  ): void {
    this.logFn({
      event,
      at: this.nowFn(),
      // 无论来源气泡是否为空，五个诊断字段都必须存在。
      trigger,
      source: item?.source ?? "queue",
      mode: this.ctx.mode,
      tucked: this.ctx.tucked,
      bubbleOn: this.ctx.bubbleOn,
      queueLength: this.pending.length + (this.current ? 1 : 0),
      id: item?.id,
      priority: item?.priority,
      streamId: item?.streamId,
      detail: extra.detail,
    });
  }
}

export function createPetBubbleQueue(deps: PetBubbleQueueDeps): PetBubbleQueue {
  return new PetBubbleQueue(deps);
}
