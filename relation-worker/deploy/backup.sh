#!/usr/bin/env bash
#
# SQLite 热备份（T-31 / S5，T-70 升级）：
#   - 首选 Node 22.18+ 的 `node:sqlite` + `VACUUM INTO`（只读打开源库，服务器同款 Node，
#     目标机即使没有 sqlite3 CLI 也能备份）；
#   - Node 不可用时才回退 sqlite3 CLI 的 `.backup`；
#   - 备份后只读校验 `PRAGMA integrity_check`（必须为 ok）、`PRAGMA foreign_key_check`（0 违规）、
#     `PRAGMA user_version`（默认要求 >= 5）与表数（默认 >= EXPECTED_MIN_TABLES=26）及关键表存在性；
#   - 失败不覆盖旧备份，临时文件（含 -wal/-shm/-journal 边车文件）自动清理（绝不动线上源库 WAL）；
#   - 默认保留 7 天，由 cron 每天 03:00 调用。
#
# 用法：
#   DB_PATH=/var/lib/maltese-relation/relation.sqlite \
#   BACKUP_DIR=/var/backups/maltese-relation \
#   RETENTION_DAYS=7 \
#   EXPECTED_MIN_TABLES=26 \
#   MIN_USER_VERSION=5 \
#   /opt/maltese-relation/deploy/backup.sh
#
# 兼容说明：若确需在迁移前备份旧 schema，可显式指定 EXPECTED_MIN_TABLES 与 MIN_USER_VERSION；
# 默认参数严格对齐 T-70 v5（26 张表、user_version=5、含 sync_items/sync_ops/sync_state）。

set -Eeuo pipefail

DB_PATH="${DB_PATH:-/var/lib/maltese-relation/relation.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/maltese-relation}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
EXPECTED_MIN_TABLES="${EXPECTED_MIN_TABLES:-26}"
MIN_USER_VERSION="${MIN_USER_VERSION:-5}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

umask 077
mkdir -p "$BACKUP_DIR"

log() {
  printf '{"ts":"%s","level":"%s","msg":"%s"%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "${3:-}"
}

fail() {
  log "error" "$1"
  exit 2
}

[[ "$EXPECTED_MIN_TABLES" =~ ^[0-9]+$ ]] || fail "EXPECTED_MIN_TABLES must be a non-negative integer"
[[ "$MIN_USER_VERSION" =~ ^[0-9]+$ ]] || fail "MIN_USER_VERSION must be a non-negative integer"
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || fail "RETENTION_DAYS must be a non-negative integer"

if [[ ! -f "$DB_PATH" ]]; then
  fail "database not found: $DB_PATH"
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$BACKUP_DIR/relation-$STAMP.sqlite"
TMP="$TARGET.tmp"

# shellcheck disable=SC2329  # trap 间接调用
cleanup() {
  # 只清理本次备份临时文件及其边车文件，绝不触碰 $DB_PATH 或线上 -wal/-shm。
  rm -f "$TMP" "$TMP-wal" "$TMP-shm" "$TMP-journal"
}
trap cleanup EXIT

cleanup

USE_NODE=0
if [[ -n "$NODE_BIN" ]] && "$NODE_BIN" --disable-warning=ExperimentalWarning -e 'require("node:sqlite")' >/dev/null 2>&1; then
  USE_NODE=1
fi

if [[ "$USE_NODE" == "1" ]]; then
  "$NODE_BIN" --disable-warning=ExperimentalWarning --input-type=module - "$DB_PATH" "$TMP" <<'NODE' || fail "node:sqlite VACUUM INTO failed"
import { DatabaseSync } from "node:sqlite";
const [source, target] = process.argv.slice(2);
const db = new DatabaseSync(source, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
const escaped = target.replaceAll("'", "''");
db.exec(`VACUUM INTO '${escaped}'`);
db.close();
NODE
elif command -v sqlite3 >/dev/null 2>&1; then
  # Node 不可用时的兜底：SQLite 官方在线备份 API。
  sqlite3 "$DB_PATH" ".backup '$TMP'" || fail "sqlite3 .backup failed"
else
  fail "neither node:sqlite nor sqlite3 is available"
fi

if [[ ! -s "$TMP" ]]; then
  fail "backup file is empty"
fi

INTEGRITY="unknown"
TABLES="0"
USER_VERSION="0"
FK_ERRORS="0"
MISSING="unknown"
if [[ "$USE_NODE" == "1" ]]; then
  IFS=$'\t' read -r INTEGRITY TABLES USER_VERSION FK_ERRORS MISSING < <(
    "$NODE_BIN" --disable-warning=ExperimentalWarning --input-type=module - "$TMP" "$EXPECTED_MIN_TABLES" <<'NODE'
import { DatabaseSync } from "node:sqlite";
const [target, minTablesRaw] = process.argv.slice(2);
const minTables = Number(minTablesRaw);
const db = new DatabaseSync(target, { readOnly: true });
const integrityRows = db.prepare("PRAGMA integrity_check").all();
const integrity = integrityRows.length === 1 && String(integrityRows[0]?.integrity_check) === "ok"
  ? "ok"
  : "failed";
const count = db.prepare(
  "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
).get();
const uv = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
const fkErrors = db.prepare("PRAGMA foreign_key_check").all().length;
const required = ["accounts", "devices"];
if (minTables >= 26) required.push("account_credentials", "sync_items", "sync_ops", "sync_state");
const presentRows = db.prepare(
  `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${required.map(() => "?").join(",")})`,
).all(...required).map((r) => String(r.name));
const presentSet = new Set(presentRows);
const missing = required.filter((t) => !presentSet.has(t));
db.close();
console.log(`${integrity}\t${Number(count?.n ?? 0)}\t${uv}\t${fkErrors}\t${missing.length === 0 ? "none" : missing.join(",")}`);
NODE
  )
elif command -v sqlite3 >/dev/null 2>&1; then
  INTEGRITY="$(sqlite3 "$TMP" 'PRAGMA integrity_check;' 2>/dev/null || true)"
  TABLES="$(sqlite3 "$TMP" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';" 2>/dev/null || true)"
  USER_VERSION="$(sqlite3 "$TMP" 'PRAGMA user_version;' 2>/dev/null || true)"
  FK_ERRORS="$(sqlite3 "$TMP" 'PRAGMA foreign_key_check;' 2>/dev/null | wc -l | tr -d ' ')"
  REQUIRED="accounts,devices"
  if (( EXPECTED_MIN_TABLES >= 26 )); then REQUIRED="accounts,devices,account_credentials,sync_items,sync_ops,sync_state"; fi
  MISSING=""
  IFS=',' read -ra REQ_ARR <<< "$REQUIRED"
  for t in "${REQ_ARR[@]}"; do
    found="$(sqlite3 "$TMP" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='$t';" 2>/dev/null || true)"
    if [[ "$found" != "1" ]]; then MISSING="${MISSING:+$MISSING,}$t"; fi
  done
  [[ -n "$MISSING" ]] || MISSING="none"
  [[ "$FK_ERRORS" == "0" ]] || true
else
  fail "no sqlite runtime available for integrity check"
fi

# 清理校验阶段可能产生的临时边车（只清理 TMP 前缀，不动源库）。
rm -f "$TMP-wal" "$TMP-shm" "$TMP-journal"

[[ "$INTEGRITY" == "ok" ]] || fail "integrity_check failed"
[[ "$FK_ERRORS" == "0" ]] || fail "foreign_key_check failed: $FK_ERRORS violations"
[[ "$TABLES" =~ ^[0-9]+$ ]] || fail "table count unreadable"
(( TABLES >= EXPECTED_MIN_TABLES )) || fail "table count is $TABLES, expected >= $EXPECTED_MIN_TABLES"
[[ "$USER_VERSION" =~ ^[0-9]+$ ]] || fail "user_version unreadable"
(( USER_VERSION >= MIN_USER_VERSION )) || fail "PRAGMA user_version is $USER_VERSION, expected >= $MIN_USER_VERSION"
[[ "$MISSING" == "none" ]] || fail "required tables missing: $MISSING"

mv "$TMP" "$TARGET"
chmod 600 "$TARGET"
rm -f "$TMP-wal" "$TMP-shm" "$TMP-journal"
trap - EXIT
SIZE="$(du -h "$TARGET" | awk '{print $1}')"
log "info" "backup ok" ",\"file\":\"$TARGET\",\"size\":\"$SIZE\",\"tables\":$TABLES,\"user_version\":$USER_VERSION"

# 轮转：只删本目录里超过 RETENTION_DAYS 的备份（仅 relation-*.sqlite），不碰其它文件。
while IFS= read -r old; do
  [[ -n "$old" ]] || continue
  log "info" "backup rotated" ",\"file\":\"$old\""
  rm -f "$old"
done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'relation-*.sqlite' -mtime +"$RETENTION_DAYS" -print 2>/dev/null || true)

exit 0
