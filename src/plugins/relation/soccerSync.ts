import type { SoccerAction, SoccerCommand, SoccerSceneAdapter, SoccerSnapshot } from "./soccerTypes";

export interface SoccerTransport {
  soccerActive(relationId: string): Promise<SoccerSnapshot | null>;
  soccerGet(matchId: string): Promise<SoccerSnapshot>;
  soccerCreate(relationId: string, clientActionId: string): Promise<SoccerSnapshot>;
  soccerAct(matchId: string, command: SoccerCommand): Promise<SoccerSnapshot>;
  soccerResign(matchId: string, clientActionId: string, version: number): Promise<SoccerSnapshot>;
  soccerInvitation(matchId: string, operation: "accept" | "reject" | "cancel", clientActionId: string, version: number): Promise<SoccerSnapshot>;
}

type Pending = { kind: "create"; id: string } | { kind: "act"; matchId: string; command: SoccerCommand } | { kind: "resign" | "accept" | "reject" | "cancel"; matchId: string; id: string; version: number };
export interface SoccerSyncState { snapshot: SoccerSnapshot | null; pending: boolean; error: unknown | null; retryAt?: number }

export function soccerRetryDelay(error: unknown): number {
  if (typeof error !== "object" || error === null || !("status" in error) || error.status !== 429) return 0;
  const seconds = "retryAfterSeconds" in error ? error.retryAfterSeconds : null;
  return Math.max(2, typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 2) * 1000;
}

/** One controller per visible game; snapshots and scores always originate at the server. */
export class SoccerSync {
  private current: SoccerSnapshot | null = null;
  private pending: Pending | null = null;
  private running = false;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private epoch = 0;
  private retryAt = 0;
  private readonly api: SoccerTransport;
  private readonly relationId: string;
  private readonly notify: (state: SoccerSyncState) => void;
  private readonly adapter?: SoccerSceneAdapter;

  constructor(api: SoccerTransport, relationId: string,
    notify: (state: SoccerSyncState) => void, adapter?: SoccerSceneAdapter) {
    this.api = api;
    this.relationId = relationId;
    this.notify = notify;
    this.adapter = adapter;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.epoch++;
    void this.poll(this.epoch);
  }

  stop(): void {
    this.running = false;
    this.epoch++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
    this.current = null;
    this.retryAt = 0;
    this.adapter?.dispose();
  }

  create(): Promise<void> {
    if (!this.running || this.pending || this.current?.status === "playing" || this.current?.status === "pending" || this.busy || Date.now() < this.retryAt) return Promise.reject(new Error("soccer_busy"));
    this.pending = { kind: "create", id: crypto.randomUUID() };
    return this.retry();
  }

  act(action: SoccerAction): Promise<void> {
    if (!this.running || this.pending || this.busy || Date.now() < this.retryAt || !this.current || this.current.status !== "playing") return Promise.reject(new Error("soccer_busy"));
    this.pending = { kind: "act", matchId: this.current.match_id, command: { ...action, client_action_id: crypto.randomUUID(), turn: this.current.turn, version: this.current.version } };
    return this.retry();
  }

  resign(): Promise<void> {
    if (!this.running || this.pending || this.busy || Date.now() < this.retryAt || !this.current || this.current.status !== "playing") return Promise.reject(new Error("soccer_busy"));
    this.pending = { kind: "resign", matchId: this.current.match_id, id: crypto.randomUUID(), version: this.current.version };
    return this.retry();
  }

  invitation(kind: "accept" | "reject" | "cancel"): Promise<void> {
    if (!this.running || this.pending || this.busy || Date.now() < this.retryAt || !this.current || this.current.status !== "pending") return Promise.reject(new Error("soccer_busy"));
    this.pending = { kind, matchId: this.current.match_id, id: crypto.randomUUID(), version: this.current.version };
    return this.retry();
  }

  async retry(): Promise<void> {
    if (!this.running || !this.pending || this.busy || Date.now() < this.retryAt) throw new Error("soccer_busy");
    const pending = this.pending;
    const epoch = this.epoch;
    this.busy = true;
    this.emit(null);
    try {
      const response = pending.kind === "create" ? await this.api.soccerCreate(this.relationId, pending.id)
        : pending.kind === "act" ? await this.api.soccerAct(pending.matchId, pending.command)
        : pending.kind === "resign" ? await this.api.soccerResign(pending.matchId, pending.id, pending.version)
        : await this.api.soccerInvitation(pending.matchId, pending.kind, pending.id, pending.version);
      if (this.running && epoch === this.epoch) {
        this.retryAt = 0;
        this.pending = null;
        this.accept(response, pending.kind === "create");
      }
    } catch (error) {
      if (this.running && epoch === this.epoch) {
        this.retryAt = Math.max(this.retryAt, Date.now() + soccerRetryDelay(error));
        const status = typeof error === "object" && error !== null && "status" in error ? (error as {status: unknown}).status : 0;
        if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) this.pending = null;
        if (status === 403) { this.stop(); this.notify({ snapshot: null, pending: false, error }); }
        else {
          // A conflict means the server has moved on. Fetch its complete snapshot;
          // do not generate a fresh id and replay a command against a new version.
          if (status === 409) {
            try {
              const fresh = this.current ? await this.api.soccerGet(this.current.match_id) : await this.api.soccerActive(this.relationId);
              if (this.running && epoch === this.epoch && fresh) this.accept(fresh);
            } catch { /* The next poll will retry reconciliation. */ }
          }
          if (this.running && epoch === this.epoch) this.emit(error);
        }
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private async poll(epoch: number): Promise<void> {
    if (!this.running || epoch !== this.epoch) return;
    if (Date.now() < this.retryAt) {
      this.timer = setTimeout(() => void this.poll(epoch), this.retryAt - Date.now());
      return;
    }
    if (!this.busy) {
      this.busy = true;
      try {
        const terminal = this.current && this.current.status !== "playing" && this.current.status !== "pending";
        const result = this.current && !terminal ? await this.api.soccerGet(this.current.match_id) : await this.api.soccerActive(this.relationId);
        if (this.running && epoch === this.epoch) {
          this.retryAt = 0;
          if (result) this.accept(result, !!terminal);
          else this.emit(null);
        }
      } catch (error) {
        if (this.running && epoch === this.epoch) {
          this.retryAt = Math.max(this.retryAt, Date.now() + soccerRetryDelay(error));
          const status = typeof error === "object" && error !== null && "status" in error ? (error as {status: unknown}).status : 0;
          if (status === 403) { this.stop(); this.notify({ snapshot: null, pending: false, error }); }
          else this.emit(error);
        }
      } finally { this.busy = false; }
    }
    if (this.running && epoch === this.epoch) this.timer = setTimeout(() => void this.poll(epoch), Math.max(2000, this.retryAt - Date.now()));
  }

  private accept(snapshot: SoccerSnapshot, created = false): void {
    if (snapshot.relation_id !== this.relationId || (this.current && ((snapshot.match_id !== this.current.match_id && !(created && this.current.status !== "playing" && this.current.status !== "pending")) || (snapshot.match_id === this.current.match_id && snapshot.version < this.current.version)))) return;
    this.current = snapshot;
    this.adapter?.render(snapshot);
    this.emit(null);
  }

  private emit(error: unknown | null): void { this.notify({ snapshot: this.current, pending: this.pending !== null, error, retryAt: this.retryAt }); }
}
