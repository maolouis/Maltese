/**
 * 标准 SQLite 上的 D1 适配层（仅测试使用）。
 *
 * 本机 workerd 无法启动（见 docs/t31-m0-spike.md §10.2），M1 用 node:sqlite
 * 在同源 SQLite 引擎上跑真实 CRUD / 约束 / 事务集成测试；Worker 代码本身只依赖
 * D1DatabaseLike，部署时可原样换成 Cloudflare 的 D1Database。
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../../src/db.ts";

function toParams(values: unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === undefined) return null;
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
      return value;
    }
    throw new TypeError(`sqlite-d1: 不支持的绑定参数类型 ${typeof value}`);
  });
}

class SqliteStatement implements D1PreparedStatementLike {
  db: DatabaseSync;
  sql: string;
  params: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqliteStatement(this.db, this.sql, toParams(values));
  }

  async first<T = unknown>(): Promise<T | null> {
    const row = this.statement().get(...this.params) as T | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    const rows = this.statement().all(...this.params) as T[];
    return { results: rows };
  }

  async run(): Promise<D1ResultLike> {
    return this.runSync();
  }

  /**
   * 同步执行：batch 的事务窗口内不能有 `await` 让出点，否则并发请求会插进
   * BEGIN IMMEDIATE 与 COMMIT 之间（`cannot start a transaction within a
   * transaction`，或第二个 ROLLBACK 把第一个事务一起回滚）。生产适配层
   * `server/sqlite-d1.ts` 用的是同一套同步执行语义。
   */
  runSync(): D1ResultLike {
    const result = this.statement().run(...this.params);
    const changes = Number(result.changes);
    return {
      success: true,
      meta: { changes, rows_written: changes },
      changes,
    };
  }

  statement(): StatementSync {
    return this.db.prepare(this.sql);
  }
}

export class SqliteD1 implements D1DatabaseLike {
  db: DatabaseSync;

  constructor(location = ":memory:") {
    this.db = new DatabaseSync(location);
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  applyMigration(sql: string): void {
    this.db.exec(sql);
  }

  /** 按文件名顺序执行 migrations/ 下的全部迁移（0001 → 0005）。 */
  migrateAll(migrationsDir: string): void {
    for (const file of ["0001_init.sql", "0002_pairing.sql", "0003_soccer.sql", "0004_soccer_invitations.sql", "0005_sync.sql"]) {
      this.applyMigration(readFileSync(path.join(migrationsDir, file), "utf8"));
    }
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqliteStatement(this.db, query);
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]> {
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

  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...toParams(params)) as T[];
  }

  scalar<T = unknown>(sql: string, ...params: unknown[]): T | null {
    const row = this.db.prepare(sql).get(...toParams(params)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const values = Object.values(row);
    return (values[0] as T) ?? null;
  }

  close(): void {
    this.db.close();
  }
}
