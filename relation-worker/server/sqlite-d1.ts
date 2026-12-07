/**
 * 生产版 `node:sqlite` → D1 适配层（T-31 / S3）。
 *
 * 与 tests/support/sqlite-d1.ts 的语义保持一致（first/all/run/batch/changedRows），
 * 但补齐生产要求：
 *   - 打开即 WAL + synchronous=NORMAL + foreign_keys=ON + busy_timeout=5000；
 *   - batch 用 BEGIN IMMEDIATE / COMMIT / ROLLBACK，和 D1 的原子批量一致；
 *   - `PRAGMA user_version` 幂等迁移 0001_init.sql（只有 8 张表，不建 meta 表）；
 *   - 启动前创建目录（700）、启动后收紧 DB 文件（600）；
 *   - /readyz 用 SELECT 1 + BEGIN IMMEDIATE/ROLLBACK 做读写探针。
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

export const SCHEMA_VERSION = 1;
export const MIGRATION_FILE = "0001_init.sql";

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

  async run(): Promise<D1ResultLike> {
    const result = this.owner.statementFor(this.sql).run(...this.params);
    const changes = Number(result.changes);
    return {
      success: true,
      meta: { changes, rows_written: changes },
      changes,
    };
  }
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: boolean;
  /** 旧库已有 accounts 但 user_version=0 时只打标，不重复建表。 */
  stampedExisting: boolean;
}

export class SqliteD1 implements D1DatabaseLike {
  readonly db: DatabaseSync;
  readonly location: string;
  private readonly statements = new Map<string, StatementSync>();
  private journalModeValue = "unknown";
  private closed = false;

  constructor(location: string) {
    this.location = location;
    this.db = new DatabaseSync(location);
    this.applyPragmas();
  }

  get journalMode(): string {
    return this.journalModeValue;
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

  async batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]> {
    const results: D1ResultLike[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of statements) {
        results.push(await statement.run());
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
   * 迁移：只支持 v1。
   *  - user_version=0 且无 accounts：事务执行 0001_init.sql + 标 1；
   *  - user_version=0 且已有 accounts：旧库/手工库，直接标 1；
   *  - user_version=1：校验 accounts 存在后原地不动（幂等）；
   *  - user_version>1：拒绝启动（未来版本不匹配）。
   */
  migrate(migrationsDir: string, logger?: Logger): MigrationResult {
    const from = this.userVersion();
    if (from > SCHEMA_VERSION) {
      throw new Error(
        `数据库 user_version=${from} 高于本服务支持的 ${SCHEMA_VERSION}；拒绝启动，请先升级服务端`,
      );
    }
    if (from === SCHEMA_VERSION) {
      if (!this.hasTable("accounts")) {
        throw new Error("数据库 user_version=1 但缺少 accounts 表，疑似损坏；请从备份恢复");
      }
      return { from, to: from, applied: false, stampedExisting: false };
    }

    const migrationPath = path.join(migrationsDir, MIGRATION_FILE);
    if (!existsSync(migrationPath)) {
      throw new Error(`找不到迁移文件：${migrationPath}（检查 MIGRATIONS_DIR）`);
    }
    const sql = readFileSync(migrationPath, "utf8");

    if (this.hasTable("accounts")) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      logger?.warn("existing schema without user_version stamped", {
        user_version: SCHEMA_VERSION,
        tables: this.countTables(),
      });
      return { from: 0, to: SCHEMA_VERSION, applied: false, stampedExisting: true };
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(sql);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 保留原始错误。
      }
      throw error;
    }
    logger?.info("schema migrated", {
      from,
      to: SCHEMA_VERSION,
      tables: this.countTables(),
    });
    return { from, to: SCHEMA_VERSION, applied: true, stampedExisting: false };
  }

  /** SELECT 1 + BEGIN IMMEDIATE/ROLLBACK：只证明“能读能拿写锁”，不改任何表。 */
  readyProbe(): { ok: true } | { ok: false; error: string } {
    try {
      const row = this.statementFor("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      if (!row || row.ok !== 1) return { ok: false, error: "select_probe_failed" };
      this.db.exec("BEGIN IMMEDIATE;");
      this.db.exec("ROLLBACK;");
      return { ok: true };
    } catch (error) {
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
