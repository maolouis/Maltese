#!/usr/bin/env node
/**
 * T-70 内测离线预置账号工具（纯 Node ESM，仅使用内置模块，可直接 `node` 执行，不依赖 TS）。
 *
 * 用途：`ACCOUNT_V2_REGISTER_ENABLED=0`（默认）时公网注册返回 `403 registration_disabled`，
 * 管理员在服务器本机用本脚本受控创建账号（写 `accounts` + `account_credentials` 两张表，
 * 不预插 `devices` —— 客户端随后通过 `POST /v2/auth/login` 自行建立设备与 token）。
 *
 * 密码学参数严格对齐 `src/account-v2.ts` 的 `passwordHash`：
 *   PBKDF2-HMAC-SHA256，210,000 次迭代，salt = 16 字节随机值（32 位小写 hex 存储），
 *   派生 32 字节（256 bit）小写 hex；恢复码 = 32 字节随机 hex（64 字符，sha256 后入库）。
 *
 * 用法（在服务器上，建议 root 执行以便写入 /var/lib 下的 DB）：
 *   sudo node /opt/maltese-relation/server/tools/provision-account.mjs \
 *     --name "老板" \
 *     [--db /var/lib/maltese-relation/relation.sqlite] \
 *     [--max-accounts 20]
 *
 * 说明：
 *   - --max-accounts 默认取环境变量 MAX_ACCOUNTS，未设置时默认 20；0 表示不限数量。
 *   - 明文一次性密码与恢复码只在终端打印这一次，绝不写文件、日志或数据库明文字段；
 *     请立即抄入离线密码管理器，切勿贴进聊天群/git。执行前确认终端未在录屏/共享。
 *   - 脚本使用 `BEGIN IMMEDIATE` 原子检查账号上限并插入，可与运行中的服务端（WAL）并发安全执行。
 */

import { randomBytes, randomUUID, createHash, pbkdf2Sync } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const ITERATIONS = 210_000;
const KEY_BYTES = 32;
const SALT_BYTES = 16;

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function failStatic(msg, code = 1) {
  process.stderr.write(`[provision] ERROR: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node provision-account.mjs --name <1..24字> [--db <path>] [--max-accounts <n>]\n");
      process.exit(0);
    }
    if (arg === "--db" || arg === "--name" || arg === "--max-accounts") {
      const val = argv[i + 1];
      if (val === undefined) failStatic(`missing value for ${arg}`);
      out[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
      i += 1;
      continue;
    }
    failStatic(`unknown argument (use --help for usage)`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = args.db ?? process.env.DB_PATH ?? "/var/lib/maltese-relation/relation.sqlite";
  const nameRaw = args.name ?? "";
  if (typeof nameRaw !== "string" || /[\u0000-\u001f\u007f]/.test(nameRaw)) {
    failStatic("--name 包含非法控制字符");
  }
  const name = nameRaw.trim();
  const nameChars = Array.from(name).length;
  if (nameChars < 1 || nameChars > 24) {
    failStatic("--name 必须为 1..24 个字符（与 accounts.display_name CHECK 一致）");
  }

  const maxRaw = args.maxAccounts ?? process.env.MAX_ACCOUNTS ?? "20";
  if (!/^\d+$/.test(String(maxRaw)) || Number(maxRaw) > 1_000_000) {
    failStatic("--max-accounts 必须是 0..1000000 的整数（0 表示不限）");
  }
  const maxAccounts = Number(maxRaw);

  if (!existsSync(dbPath)) {
    failStatic(`数据库文件不存在：${dbPath}（请先启动服务端完成迁移，或传正确的 --db）`);
  }

  const password = randomBytes(18).toString("base64url"); // 24 个可见 ASCII 字符（144 bit 熵）
  const recoveryCode = randomBytes(32).toString("hex"); // 64 位小写 hex（与 recover 接口校验一致）
  const passwordSalt = randomBytes(SALT_BYTES).toString("hex");
  const saltBytes = Buffer.from(passwordSalt, "hex");
  const passwordHash = pbkdf2Sync(Buffer.from(password, "utf8"), saltBytes, ITERATIONS, KEY_BYTES, "sha256").toString("hex");
  const recoveryHash = sha256Hex(recoveryCode);
  const inviteCodeHash = sha256Hex(randomBytes(32).toString("hex"));
  const accountId = randomUUID();
  const nowSec = Math.floor(Date.now() / 1000);

  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    failStatic(`无法打开数据库：${err?.code ?? "open_failed"}`);
  }

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");

    const uv = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (!Number.isInteger(uv) || uv < 2) {
      failStatic(`数据库 PRAGMA user_version=${uv} 过低（至少需要 user_version >= 2 的 account_credentials 表）`);
    }
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('accounts', 'account_credentials')")
      .all()
      .map((r) => String(r.name));
    if (!tableRows.includes("accounts") || !tableRows.includes("account_credentials")) {
      failStatic("数据库缺少 accounts 或 account_credentials 表（迁移未完成）");
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const countRow = db.prepare("SELECT COUNT(*) AS n FROM accounts").get();
      const currentCount = Number(countRow?.n ?? 0);
      if (maxAccounts > 0 && currentCount >= maxAccounts) {
        db.exec("ROLLBACK");
        failStatic(`账号数 ${currentCount} 已达到 MAX_ACCOUNTS=${maxAccounts} 上限，未创建任何账号`, 3);
      }

      db.prepare(
        "INSERT INTO accounts (account_id, display_name, invite_code_hash, status, created_at) VALUES (?, ?, ?, 'active', ?)",
      ).run(accountId, name, inviteCodeHash, nowSec);
      db.prepare(
        "INSERT INTO account_credentials (account_id, password_salt, password_hash, recovery_hash, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(accountId, passwordSalt, passwordHash, recoveryHash, nowSec);
      db.exec("COMMIT");

      const afterRow = db.prepare("SELECT COUNT(*) AS n FROM accounts").get();
      process.stdout.write([
        "[provision] 账号已创建（未创建任何设备；首次登录由 /v2/auth/login 自动建立设备）：",
        `  account_id   = ${accountId}`,
        `  display_name = ${name}`,
        `  当前账号总数 = ${Number(afterRow?.n ?? 0)}${maxAccounts > 0 ? ` / 上限 ${maxAccounts}` : "（不限）"}`,
        "",
        "==================== 仅显示这一次，请立即离线妥善保存 ====================",
        `  一次性密码   : ${password}`,
        `  恢复码(64hex): ${recoveryCode}`,
        "====================================================================",
        "安全提示：明文密码与恢复码不会写入任何文件/日志；库中仅保存 PBKDF2 哈希与 SHA-256 哈希。",
        "登录方式：客户端使用上面的 account_id 与一次性密码调 POST /v2/auth/login。",
        "",
      ].join("\n"));
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore rollback error */ }
      if (String(err?.code ?? "").startsWith("ERR_SQLITE_CONSTRAINT")) {
        failStatic("数据库约束冲突（可能账号上限条件或约束检查未通过），未创建账号");
      }
      throw err;
    }
  } catch (err) {
    process.stderr.write(`[provision] ERROR: 写入失败 (${err?.code ?? err?.name ?? "unknown"})，未输出明文凭证。\n`);
    process.exitCode = 1;
  } finally {
    try { db.close(); } catch { /* ignore close error */ }
  }
}

main();
