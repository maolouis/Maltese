/**
 * JSON Lines 结构化日志（T-31 / S4）。
 *
 * 只写 stdout，交给 systemd/journald 收集；字段先过 security.sanitizeLogFields，
 * 因此 token / Authorization / invite code 即使被误传也不会落盘。
 */

import { sanitizeLogFields } from "./security.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export type LogSink = (line: string) => void;

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  sink?: LogSink;
  now?: () => Date;
}

const defaultSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text ?? "{}";
  } catch {
    return "{\"level\":\"error\",\"msg\":\"log_serialize_failed\"}";
  }
}

export function createLogger(
  level: LogLevel,
  options: LoggerOptions = {},
): Logger {
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? (() => new Date());
  const threshold = LEVEL_WEIGHT[level];

  function write(entryLevel: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[entryLevel] < threshold) return;
    const entry = {
      ts: now().toISOString(),
      level: entryLevel,
      msg: message,
      ...sanitizeLogFields(fields),
    };
    try {
      sink(safeStringify(entry));
    } catch {
      // 日志失败不能影响业务；systemd 会看到进程仍存活。
    }
  }

  return {
    level,
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
