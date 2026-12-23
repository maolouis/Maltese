/**
 * 单命令入口：`node server/main.ts`（T-31 / S2 + S5）。
 *
 * 启动顺序：校验配置 → 建目录 → 打开 SQLite（WAL）→ 幂等迁移 → 读写探针
 * → 创建 HTTP 服务 → 输出结构化启动日志。SIGINT/SIGTERM 时先停止接收新请求，
 * 再 checkpoint WAL、关闭数据库；10 秒未完成则强制退出，交给 systemd 重启。
 *
 * 日志绝不打印 BOOTSTRAP_INVITE_CODE / token / Authorization / 请求体。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigError,
  describeConfig,
  loadConfig,
  type ServerConfig,
} from "./config.ts";
import { createRelationServer, type WorkerLike, type RelationServer } from "./http-bridge.ts";
import type { IpGateOptions } from "./ip-gate.ts";
import { createLogger, type LogSink, type Logger } from "./logger.ts";
import {
  prepareDatabasePath,
  secureDatabaseFile,
  SqliteD1,
  type MigrationResult,
} from "./sqlite-d1.ts";
import type { Env } from "../src/db.ts";

export interface StartServerOverrides {
  logger?: Logger;
  logSink?: LogSink;
  gateOptions?: IpGateOptions;
  worker?: WorkerLike;
  envOverrides?: Partial<Env>;
}

export interface RunningServer {
  server: RelationServer["server"];
  relationServer: RelationServer;
  gate: RelationServer["gate"];
  db: SqliteD1;
  config: ServerConfig;
  logger: Logger;
  port: number;
  migration: MigrationResult;
  close(): Promise<void>;
}

const SHUTDOWN_FORCE_MS = 10_000;
const SWEEP_INTERVAL_MS = 60_000;

async function listenOn(server: RelationServer["server"], host: string, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  const address = server.address();
  if (address && typeof address === "object") return address.port;
  return port;
}

export async function startServer(
  config: ServerConfig,
  overrides: StartServerOverrides = {},
): Promise<RunningServer> {
  const logger =
    overrides.logger ??
    createLogger(config.logLevel, overrides.logSink ? { sink: overrides.logSink } : {});

  prepareDatabasePath(config.dbPath, logger);

  const db = new SqliteD1(config.dbPath);
  let migration: MigrationResult;
  try {
    migration = db.migrate(config.migrationsDir, logger);
    secureDatabaseFile(config.dbPath, logger);
    const probe = db.readyProbe();
    if (!probe.ok) {
      throw new Error(`数据库读写探针失败：${probe.error}`);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  if (config.bootstrapInviteCode) {
    const accounts = Number(db.scalar<number>("SELECT COUNT(*) FROM accounts") ?? 0);
    if (accounts > 0) {
      logger.warn("BOOTSTRAP_INVITE_CODE is set but accounts already exist; remove it from env", {
        accounts,
      });
    }
  }

  const relationServer = createRelationServer({
    config,
    db,
    logger,
    worker: overrides.worker,
    envOverrides: overrides.envOverrides,
    gateOptions: {
      ...overrides.gateOptions,
      onRegisterCircuitOpen: (failures) => {
        overrides.gateOptions?.onRegisterCircuitOpen?.(failures);
      },
    },
  });

  let actualPort: number;
  try {
    actualPort = await listenOn(relationServer.server, config.host, config.port);
  } catch (error) {
    db.checkpoint("PASSIVE");
    db.close();
    throw error;
  }

  relationServer.server.on("error", (error) => {
    logger.error("http server error", { error });
  });

  const sweepTimer = setInterval(() => {
    relationServer.gate.sweep();
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    clearInterval(sweepTimer);
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => {
        relationServer.server.closeAllConnections?.();
        resolve();
      }, 5000);
      force.unref();
      relationServer.server.close(() => {
        clearTimeout(force);
        resolve();
      });
    });
    try {
      db.checkpoint("TRUNCATE");
    } catch (error) {
      logger.warn("wal checkpoint failed on shutdown", { error });
    }
    db.close();
  };

  logger.info("maltese-relation server listening", {
    host: config.host,
    port: actualPort,
    environment: config.environment,
    trust_proxy: config.trustProxy,
    account_v2_enabled: config.accountV2Enabled,
    account_v2_register_enabled: config.accountV2RegisterEnabled,
    sync_enabled: config.syncEnabled,
    chat_relay_enabled: config.chatRelayEnabled,
    pairing_enabled: config.pairingEnabled,
    max_accounts: config.maxAccounts ?? 0,
    tls_enabled: Boolean(config.tlsCertPath && config.tlsKeyPath),
    user_version: migration.to,
    tables: db.countTables(),
    journal_mode: db.journalMode,
    node_version: process.version,
    bootstrap_invite_code: Boolean(config.bootstrapInviteCode),
    log_level: config.logLevel,
    max_body_bytes: config.maxBodyBytes,
    allowed_origins: config.allowedOrigins,
  });

  return {
    server: relationServer.server,
    relationServer,
    gate: relationServer.gate,
    db,
    config,
    logger,
    port: actualPort,
    migration,
    close,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const current = fileURLToPath(import.meta.url);
  const left = path.resolve(entry);
  const right = path.resolve(current);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function writeStartupError(error: unknown): void {
  const message =
    error instanceof ConfigError
      ? error.message
      : error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      msg: "startup failed",
      error: message.slice(0, 300),
    })}\n`,
  );
}

async function main(): Promise<void> {
  let config: ServerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    writeStartupError(error);
    process.exitCode = 2;
    return;
  }

  const logger = createLogger(config.logLevel);
  let running: RunningServer | null = null;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown requested", { signal });
    const force = setTimeout(() => {
      logger.error("shutdown timed out; forcing exit");
      process.exit(1);
    }, SHUTDOWN_FORCE_MS);
    force.unref();
    try {
      await running?.close();
      logger.info("shutdown complete");
      process.exit(0);
    } catch (error) {
      logger.error("shutdown failed", { error });
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", (error) => {
    logger.error("uncaught exception", { error });
    process.exit(1);
  });
  process.on("unhandledRejection", (error) => {
    logger.error("unhandled rejection", { error });
    process.exit(1);
  });

  try {
    running = await startServer(config, { logger });
  } catch (error) {
    logger.error("startup failed", { error });
    process.exitCode = 1;
    return;
  }
}

if (isEntrypoint()) {
  void main();
}
