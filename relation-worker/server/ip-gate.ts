/**
 * 桥接层 IP 闸门（T-31 / S4）。
 *
 * 背景：Worker 内的注册限流是进程内 Map，重启清零；公网扫描还会持续写入。
 * 这里在 Node 侧再加一道有界闸门：
 *   - 单 IP 总请求 120 次/分钟 → 429 + Retry-After 60；
 *   - 单 IP 认证失败（401/403）30 次/分钟 → 429 + Retry-After 300；
 *   - 全局注册失败 100 次/小时 → 注册入口熔断 10 分钟（503）。
 *
 * 关键：IP 由 http-bridge 用真实 socket.remoteAddress 传入，绝不信任
 * X-Forwarded-For / cf-connecting-ip（除非显式 TRUST_PROXY=1）。
 * Map 用 LRU 上限（默认 10k）并在 sweep 时清理过期项，避免内存无限增长。
 */

export type GateRejectReason = "ip_rate_limited" | "ip_auth_failed" | "register_circuit_open";

export interface GateReject {
  ok: false;
  status: 429 | 503;
  retryAfterSeconds: number;
  reason: GateRejectReason;
}

export type GateDecision = { ok: true } | GateReject;

export interface IpGateOptions {
  /** 单 IP 每分钟总请求。 */
  maxRequestsPerMinutePerIp?: number;
  /** 单 IP 每分钟 401/403 次数。 */
  maxAuthFailuresPerMinutePerIp?: number;
  /** 追踪的 IP 上限（LRU 淘汰）。 */
  maxTrackedIps?: number;
  /** 全局注册失败阈值（默认 100 次/小时）。 */
  registerFailureLimit?: number;
  registerFailureWindowMs?: number;
  /** 熔断持续时间（默认 10 分钟）。 */
  registerBreakerMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
  /** 熔断首次打开时回调（用于日志；只回调一次）。 */
  onRegisterCircuitOpen?: (failures: number) => void;
}

interface IpEntry {
  windowStartMs: number;
  requests: number;
  authFailStartMs: number;
  authFailures: number;
  lastSeenMs: number;
}

const MINUTE_MS = 60_000;

export class IpGate {
  private readonly entries = new Map<string, IpEntry>();
  private registerFailures: number[] = [];
  private registerBreakerUntilMs = 0;
  private evictions = 0;
  private readonly now: () => number;

  readonly maxRequestsPerMinutePerIp: number;
  readonly maxAuthFailuresPerMinutePerIp: number;
  readonly maxTrackedIps: number;
  readonly registerFailureLimit: number;
  readonly registerFailureWindowMs: number;
  readonly registerBreakerMs: number;
  private readonly onRegisterCircuitOpen?: (failures: number) => void;

  constructor(options: IpGateOptions = {}) {
    this.maxRequestsPerMinutePerIp = options.maxRequestsPerMinutePerIp ?? 120;
    this.maxAuthFailuresPerMinutePerIp = options.maxAuthFailuresPerMinutePerIp ?? 30;
    this.maxTrackedIps = options.maxTrackedIps ?? 10_000;
    this.registerFailureLimit = options.registerFailureLimit ?? 100;
    this.registerFailureWindowMs = options.registerFailureWindowMs ?? 3_600_000;
    this.registerBreakerMs = options.registerBreakerMs ?? 600_000;
    this.onRegisterCircuitOpen = options.onRegisterCircuitOpen;
    this.now = options.now ?? (() => Date.now());
  }

  /** 已追踪 IP 数（测试/监控用）。 */
  get size(): number {
    return this.entries.size;
  }

  /** LRU 淘汰计数（测试用）。 */
  get evictedCount(): number {
    return this.evictions;
  }

  checkRequest(ip: string, pathname: string): GateDecision {
    const now = this.now();

    if (pathname === "/v1/auth/register" && this.registerCircuitOpen(now)) {
      return {
        ok: false,
        status: 503,
        retryAfterSeconds: this.remainingSeconds(this.registerBreakerUntilMs, now),
        reason: "register_circuit_open",
      };
    }

    const entry = this.entryFor(ip, now);
    this.rollWindow(entry, now);

    if (entry.requests >= this.maxRequestsPerMinutePerIp) {
      const retryAfter = Math.max(1, Math.ceil((entry.windowStartMs + MINUTE_MS - now) / 1000));
      return { ok: false, status: 429, retryAfterSeconds: retryAfter, reason: "ip_rate_limited" };
    }
    if (entry.authFailures >= this.maxAuthFailuresPerMinutePerIp) {
      // 认证失败用更长退避，压住口令/令牌爆破。
      return { ok: false, status: 429, retryAfterSeconds: 300, reason: "ip_auth_failed" };
    }

    entry.requests += 1;
    entry.lastSeenMs = now;
    return { ok: true };
  }

  /** 响应落地后记录失败计数；只对 /v1 业务路径生效。 */
  noteResponse(ip: string, pathname: string, status: number): void {
    const now = this.now();
    const entry = this.entryFor(ip, now);
    this.rollWindow(entry, now);
    entry.lastSeenMs = now;

    if (status === 401 || status === 403) {
      if (entry.authFailures === 0) entry.authFailStartMs = now;
      entry.authFailures += 1;
    }

    if (pathname === "/v1/auth/register" && status >= 400) {
      this.registerFailures.push(now);
      this.pruneRegisterFailures(now);
      if (
        this.registerFailures.length >= this.registerFailureLimit &&
        this.registerBreakerUntilMs <= now
      ) {
        this.registerBreakerUntilMs = now + this.registerBreakerMs;
        this.onRegisterCircuitOpen?.(this.registerFailures.length);
      }
    }
  }

  registerCircuitOpen(nowMs: number = this.now()): boolean {
    return this.registerBreakerUntilMs > nowMs;
  }

  /** 定期清理过期 IP 与一小时前的注册失败；由 main 每分钟调用一次。 */
  sweep(nowMs: number = this.now()): void {
    const staleBefore = nowMs - 10 * MINUTE_MS;
    for (const [ip, entry] of this.entries) {
      const windowExpired = entry.windowStartMs + MINUTE_MS <= nowMs;
      const authExpired = entry.authFailStartMs + MINUTE_MS <= nowMs;
      if (entry.lastSeenMs < staleBefore && windowExpired && authExpired) {
        this.entries.delete(ip);
      }
    }
    this.pruneRegisterFailures(nowMs);
    if (this.registerBreakerUntilMs <= nowMs) this.registerBreakerUntilMs = 0;
  }

  private rollWindow(entry: IpEntry, nowMs: number): void {
    if (entry.windowStartMs + MINUTE_MS <= nowMs) {
      entry.windowStartMs = nowMs;
      entry.requests = 0;
    }
    if (entry.authFailStartMs + MINUTE_MS <= nowMs) {
      entry.authFailStartMs = nowMs;
      entry.authFailures = 0;
    }
  }

  private entryFor(ip: string, nowMs: number): IpEntry {
    const existing = this.entries.get(ip);
    if (existing) {
      // Map 的插入顺序天然可做 LRU：命中时移到队尾。
      this.entries.delete(ip);
      this.entries.set(ip, existing);
      return existing;
    }
    while (this.entries.size >= this.maxTrackedIps) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      this.evictions += 1;
    }
    const entry: IpEntry = {
      windowStartMs: nowMs,
      requests: 0,
      authFailStartMs: nowMs,
      authFailures: 0,
      lastSeenMs: nowMs,
    };
    this.entries.set(ip, entry);
    return entry;
  }

  private pruneRegisterFailures(nowMs: number): void {
    const cutoff = nowMs - this.registerFailureWindowMs;
    if (this.registerFailures.length === 0) return;
    this.registerFailures = this.registerFailures.filter((at) => at > cutoff);
  }

  private remainingSeconds(untilMs: number, nowMs: number): number {
    return Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
  }
}
