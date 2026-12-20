/**
 * 单命令启动实测：在子进程里跑 `node server/main.ts`，用临时端口 + 临时 DB，
 * 验证结构化启动日志、/health、/readyz 和退出清理。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const relationRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = path.join(relationRoot, "migrations");
const BOOTSTRAP = "31415926";

interface StartupInfo {
  port: number;
  log: Record<string, unknown>;
}

function waitForStartup(
  child: ChildProcess,
  stdoutLines: string[],
  stderrChunks: string[],
  timeoutMs = 15_000,
): Promise<StartupInfo> {
  return new Promise((resolve, reject) => {
    let partial = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`启动超时；stderr=${stderrChunks.join("").slice(0, 500)}`));
    }, timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    };
    const handleLine = (line: string): void => {
      if (line.trim().length === 0) return;
      stdoutLines.push(line);
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry["msg"] === "maltese-relation server listening") {
          cleanup();
          resolve({ port: Number(entry["port"]), log: entry });
        }
      } catch {
        // 非 JSON 行（如 Node 自身警告）忽略。
      }
    };
    const onData = (chunk: Buffer): void => {
      partial += chunk.toString("utf8");
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(
        new Error(`进程提前退出 code=${code}; stderr=${stderrChunks.join("").slice(0, 500)}`),
      );
    };

    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("进程未在超时内退出"));
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("node server/main.ts 单命令启动 + /health + /readyz", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "maltese-main-"));
  const dbPath = path.join(dir, "relation.sqlite");
  const stdoutLines: string[] = [];
  const stderrChunks: string[] = [];

  const child = spawn(process.execPath, ["server/main.ts"], {
    cwd: relationRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      DB_PATH: dbPath,
      MIGRATIONS_DIR: migrationsDir,
      ENVIRONMENT: "test",
      BOOTSTRAP_INVITE_CODE: BOOTSTRAP,
      LOG_LEVEL: "info",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString("utf8")));

  try {
    const startup = await waitForStartup(child, stdoutLines, stderrChunks);
    assert.ok(startup.port > 0);
    assert.equal(startup.log["tables"], 23);
    assert.equal(startup.log["journal_mode"], "wal");
    assert.equal(startup.log["user_version"], 4);
    assert.equal(startup.log["bootstrap_invite_code"], true);
    assert.match(String(startup.log["node_version"]), /^v\d+/);

    const health = await fetch(`http://127.0.0.1:${startup.port}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok: boolean; stage: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.stage, "M3");

    const ready = await fetch(`http://127.0.0.1:${startup.port}/readyz`);
    assert.equal(ready.status, 200);
    const readyBody = (await ready.json()) as { ok: boolean; db: string; user_version: number };
    assert.equal(readyBody.ok, true);
    assert.equal(readyBody.db, "ok");
    assert.equal(readyBody.user_version, 4);

    const allLogs = stdoutLines.join("\n");
    assert.equal(allLogs.includes(BOOTSTRAP), false, "启动日志泄漏 bootstrap 邀请码");

    if (process.platform === "win32") {
      child.kill();
    } else {
      child.kill("SIGTERM");
    }
    await waitForExit(child);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
