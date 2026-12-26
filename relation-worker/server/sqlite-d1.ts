/**
 * 生产版 `node:sqlite` → D1 适配层（T-31 / S3）。
 *
 * 与 tests/support/sqlite-d1.ts 的语义保持一致（first/all/run/batch/changedRows），
 * 但补齐生产要求：
 *   - 打开即 WAL + synchronous=NORMAL + foreign_keys=ON + busy_timeout=5000；
 *   - batch 用 BEGIN IMMEDIATE / COMMIT / ROLLBACK，和 D1 的原子批量一致；
 *     事务窗口内零 `await`（BEGIN → runSync 循环 → COMMIT 全部同步执行），
 *     单线程下不会被并发请求或 /readyz 探针插进事务中间；
 *   - `PRAGMA user_version` 幂等迁移 0001_init.sql（只有 8 张表，不建 meta 表）；
 *   - 启动前创建目录（700）、启动后收紧 DB 文件（600）；
 *   - /readyz 用 SELECT 1 + BEGIN IMMEDIATE/ROLLBACK 做读写探针，成功结果缓存
 *     READY_PROBE_TTL_MS（3 秒），避免公网探针每次都抢写锁。
 *
 * 生产不 import tests/，实现是复制而非引用。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";

import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../src/db.ts";
import type { Logger } from "./logger.ts";

export const SCHEMA_VERSION = 5;
export const SYNC_MIGRATION_FILE = "0005_sync.sql";
export const SOCCER_INVITATION_MIGRATION_FILE = "0004_soccer_invitations.sql";
export const SOCCER_MIGRATION_FILE = "0003_soccer.sql";
export const PAIRING_MIGRATION_FILE = "0002_pairing.sql";
export const MIGRATION_FILE = "0001_init.sql";
/** `readyProbe()` 成功结果的缓存窗口；失败结果永不复用。 */
export const READY_PROBE_TTL_MS = 3_000;

function isPosix(): boolean {
  return process.platform !== "win32";
}

function toParams(values: unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === undefined) return null;
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new TypeError(`sqlite-d1: 不支持的绑定参数类型 ${typeof value}`);
  });
}

class SqliteStatement implements D1PreparedStatementLike {
  private readonly owner: SqliteD1;
  private readonly sql: string;
  private readonly params: SQLInputValue[];

  constructor(owner: SqliteD1, sql: string, params: SQLInputValue[] = []) {
    this.owner = owner;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqliteStatement(this.owner, this.sql, toParams(values));
  }

  async first<T = unknown>(): Promise<T | null> {
    const row = this.owner.statementFor(this.sql).get(...this.params) as T | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    const rows = this.owner.statementFor(this.sql).all(...this.params) as T[];
    return { results: rows };
  }

  /**
   * 同步执行（仅供 `batch()` 的事务窗口内使用）。
   *
   * `StatementSync.run` 本来就是同步的；单独拆出这个方法是让 `batch()` 能证明
   * BEGIN IMMEDIATE → COMMIT 之间没有任何 `await` 让出点。
   */
  runSync(): D1ResultLike {
    const result = this.owner.statementFor(this.sql).run(...this.params);
    const changes = Number(result.changes);
    return {
      success: true,
      meta: { changes, rows_written: changes },
      changes,
    };
  }

  async run(): Promise<D1ResultLike> {
    return this.runSync();
  }
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: boolean;
  /** 旧库已有 accounts 但 user_version=0 时只打标，不重复建表。 */
  stampedExisting: boolean;
}

export interface SqliteD1Options {
  /** `readyProbe()` 成功结果的 TTL（毫秒）；0 表示关闭缓存。 */
  readyProbeTtlMs?: number;
  /** 测试注入时钟（默认 `Date.now`）。 */
  now?: () => number;
}

export class SqliteD1 implements D1DatabaseLike {
  readonly db: DatabaseSync;
  readonly location: string;
  private readonly statements = new Map<string, StatementSync>();
  private readonly readyProbeTtlMs: number;
  private readonly clock: () => number;
  private readyCache: { atMs: number; result: { ok: true } } | null = null;
  private readyProbeExecutions = 0;
  private readyProbeCacheHits = 0;
  private journalModeValue = "unknown";
  private closed = false;

  constructor(location: string, options: SqliteD1Options = {}) {
    this.location = location;
    this.db = new DatabaseSync(location);
    this.readyProbeTtlMs = options.readyProbeTtlMs ?? READY_PROBE_TTL_MS;
    this.clock = options.now ?? (() => Date.now());
    this.applyPragmas();
  }

  get journalMode(): string {
    return this.journalModeValue;
  }

  /** 探针真实执行次数 / 缓存命中次数（运维与测试用）。 */
  get readyProbeStats(): { executions: number; cacheHits: number } {
    return { executions: this.readyProbeExecutions, cacheHits: this.readyProbeCacheHits };
  }

  private applyPragmas(): void {
    const mode = this.db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    this.journalModeValue = String(mode?.journal_mode ?? "unknown").toLowerCase();
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
  }

  /** SQL 文本（代码内固定集合）到 StatementSync 的小缓存，避免每次请求重编译。 */
  statementFor(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    if (this.statements.size >= 256) this.statements.clear();
    this.statements.set(sql, statement);
    return statement;
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqliteStatement(this, query);
  }

  /**
   * 原子批量：与 D1 语义一致，但事务窗口内绝不 `await`。
   *
   * Node 单线程下，一个不含 `await` 的同步区间不会被其它请求、`/readyz` 探针
   * 或第二条 `batch()` 插入。旧实现 `await statement.run()` 会让出微任务队列，
   * 并发时会出现：
   *   1. `cannot start a transaction within a transaction`；
   *   2. 第二个 batch 的 ROLLBACK 把第一个 batch 的事务一起回滚（半提交撕裂）。
   *
   * 对外仍保持 `async batch()` 签名，与 `D1DatabaseLike` 契约兼容。
   */
  async batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]> {
    // 非本适配器的语句只能异步执行，无法塞进同步事务窗口——先校验再开事务。
    for (const statement of statements) {
      if (!(statement instanceof SqliteStatement)) {
        throw new TypeError("sqlite-d1: batch() 只接受本适配器 prepare() 产生的语句");
      }
    }

    const results: D1ResultLike[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of statements as SqliteStatement[]) {
        results.push(statement.runSync());
      }
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 事务可能已被 SQLite 自动回滚；保留原始错误。
      }
      throw error;
    }
  }

  async exec(query: string): Promise<unknown> {
    this.db.exec(query);
    return { success: true };
  }

  /* -------------------------- 运维 / 测试辅助 -------------------------- */

  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.statementFor(sql).all(...toParams(params)) as T[];
  }

  scalar<T = unknown>(sql: string, ...params: unknown[]): T | null {
    const row = this.statementFor(sql).get(...toParams(params)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const values = Object.values(row);
    return (values[0] as T) ?? null;
  }

  userVersion(): number {
    const row = this.statementFor("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    return Number(row?.user_version ?? 0);
  }

  countTables(): number {
    return Number(
      this.scalar<number>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ) ?? 0,
    );
  }

  hasTable(name: string): boolean {
    return this.scalar<number>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
      name,
    ) === 1;
  }

  /**
   * Atomically upgrade an empty or legacy database to v5. Existing legacy
   * tables are retained, and a newer schema is never silently downgraded.
   */
  migrate(migrationsDir: string, logger?: Logger): MigrationResult {
    const from = this.userVersion();
    if (from > SCHEMA_VERSION) {
      throw new Error(`数据库 user_version=${from} 高于本服务支持的 ${SCHEMA_VERSION}；拒绝启动，请先升级服务端`);
    }
    if (from > 0 && !this.hasTable("accounts")) {
      throw new Error("数据库缺少 accounts 表，疑似损坏；请从备份恢复");
    }
    if (from >= 2 && !this.hasTable("active_partners")) {
      throw new Error("Database is missing active_partners");
    }
    if (from === SCHEMA_VERSION) {
      for (const table of [
        "soccer_matches",
        "soccer_rounds",
        "soccer_actions",
        "soccer_invitations",
        "soccer_invitation_actions",
        "sync_items",
        "sync_ops",
        "sync_state",
      ]) {
        if (!this.hasTable(table)) throw new Error(`Missing ${table} table`);
      }
      if (!this.hasTable("active_partners")) throw new Error("数据库缺少 active_partners 表，疑似损坏");
      return { from, to: from, applied: false, stampedExisting: false };
    }
    const stampedExisting = from === 0 && this.hasTable("accounts");
    const files = [
      MIGRATION_FILE,
      PAIRING_MIGRATION_FILE,
      SOCCER_MIGRATION_FILE,
      SOCCER_INVITATION_MIGRATION_FILE,
      SYNC_MIGRATION_FILE,
    ];
    const scripts = files.map((file) => {
      const migrationPath = path.join(migrationsDir, file);
      if (!existsSync(migrationPath)) throw new Error(`找不到迁移文件：${migrationPath}`);
      return readFileSync(migrationPath, "utf8");
    });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (from === 0 && !stampedExisting) this.db.exec(scripts[0]!);
      if (from < 2) this.db.exec(scripts[1]!);
      if (from < 3) this.db.exec(scripts[2]!);
      if (from < 4) this.db.exec(scripts[3]!);
      if (from < 5) this.db.exec(scripts[4]!);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* retain original error */ }
      throw error;
    }
    logger?.info("schema migrated", { from, to: SCHEMA_VERSION, tables: this.countTables() });
    return { from, to: SCHEMA_VERSION, applied: true, stampedExisting };
  }

  /**
   * SELECT 1 + BEGIN IMMEDIATE/ROLLBACK：只证明“能读能拿写锁”，不改任何表。
   *
   * 成功结果在 `READY_PROBE_TTL_MS`（默认 3 秒）内复用：公网 `/readyz` 高频请求
   * 不再每次都抢 SQLite 写锁。失败结果绝不缓存，下一请求立刻重试并暴露故障。
   */
  readyProbe(): { ok: true } | { ok: false; error: string } {
    const now = this.clock();
    const cached = this.readyCache;
    const ageMs = cached ? now - cached.atMs : -1;
    if (cached && this.readyProbeTtlMs > 0 && ageMs >= 0 && ageMs < this.readyProbeTtlMs) {
      this.readyProbeCacheHits += 1;
      return cached.result;
    }

    this.readyProbeExecutions += 1;
    try {
      const row = this.statementFor("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      if (!row || row.ok !== 1) {
        this.readyCache = null;
        return { ok: false, error: "select_probe_failed" };
      }
      this.db.exec("BEGIN IMMEDIATE;");
      this.db.exec("ROLLBACK;");
      const result: { ok: true } = { ok: true };
      this.readyCache = { atMs: now, result };
      return result;
    } catch (error) {
      this.readyCache = null;
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message.slice(0, 160) };
    }
  }

  integrityCheck(): string {
    const row = this.statementFor("PRAGMA integrity_check").get() as
      | { integrity_check?: string }
      | undefined;
    return String(row?.integrity_check ?? "unknown");
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"): void {
    this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.readyCache = null;
    this.db.close();
  }
}

/* ------------------------------------------------------------------ */
/* 路径 / 权限                                                          */
/* ------------------------------------------------------------------ */

export function prepareDatabasePath(
  dbPath: string,
  logger?: Logger,
): { createdDir: boolean } {
  const dir = path.dirname(dbPath);
  const existed = existsSync(dir);
  if (!existed) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (isPosix()) {
    try {
      const mode = statSync(dir).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        chmodSync(dir, 0o700);
        logger?.warn("db directory permissions tightened", { dir, from: mode.toString(8) });
      }
    } catch (error) {
      logger?.warn("db directory chmod failed", { dir, error });
    }
  }
  return { createdDir: !existed };
}

export function secureDatabaseFile(dbPath: string, logger?: Logger): void {
  if (!isPosix()) return;
  try {
    if (existsSync(dbPath)) chmodSync(dbPath, 0o600);
    if (existsSync(`${dbPath}-wal`)) chmodSync(`${dbPath}-wal`, 0o600);
    if (existsSync(`${dbPath}-shm`)) chmodSync(`${dbPath}-shm`, 0o600);
  } catch (error) {
    logger?.warn("db file chmod failed", { db_path: dbPath, error });
  }
}
