#!/usr/bin/env bash
#
# SQLite 热备份（T-31 / S5）：
#   - 首选 Node 22.18+ 的 `node:sqlite` + `VACUUM INTO`（服务器同款 Node，
#     目标机即使没有 sqlite3 CLI 也能备份）；
#   - Node 不可用时才回退 sqlite3 CLI 的 `.backup`；
#   - 备份后做 `PRAGMA integrity_check` 与 8 表计数校验；
#   - 失败不覆盖旧备份，临时文件自动清理；
#   - 默认保留 7 天，由 cron 每天 03:00 调用。
#
# 用法：
#   DB_PATH=/var/lib/maltese-relation/relation.sqlite \
#   BACKUP_DIR=/var/backups/maltese-relation \
#   RETENTION_DAYS=7 \
#   /opt/maltese-relation/deploy/backup.sh

set -Eeuo pipefail

DB_PATH="${DB_PATH:-/var/lib/maltese-relation/relation.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/maltese-relation}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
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

if [[ ! -f "$DB_PATH" ]]; then
  fail "database not found: $DB_PATH"
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$BACKUP_DIR/relation-$STAMP.sqlite"
TMP="$TARGET.tmp"

# shellcheck disable=SC2329  # trap 间接调用
cleanup() {
  rm -f "$TMP"
}
trap cleanup EXIT

rm -f "$TMP"

USE_NODE=0
if [[ -n "$NODE_BIN" ]] && "$NODE_BIN" -e 'require("node:sqlite")' >/dev/null 2>&1; then
  USE_NODE=1
fi

if [[ "$USE_NODE" == "1" ]]; then
  "$NODE_BIN" --input-type=module - "$DB_PATH" "$TMP" <<'NODE' || fail "node:sqlite VACUUM INTO failed"
import { DatabaseSync } from "node:sqlite";
const [source, target] = process.argv.slice(2);
const db = new DatabaseSync(source);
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
if [[ "$USE_NODE" == "1" ]]; then
  read -r INTEGRITY TABLES < <(
    "$NODE_BIN" --input-type=module - "$TMP" <<'NODE'
import { DatabaseSync } from "node:sqlite";
const [target] = process.argv.slice(2);
const db = new DatabaseSync(target);
const integrity = db.prepare("PRAGMA integrity_check").get();
const count = db.prepare(
  "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
).get();
db.close();
console.log(`${String(integrity?.integrity_check ?? "unknown")}\t${Number(count?.n ?? 0)}`);
NODE
  )
elif command -v sqlite3 >/dev/null 2>&1; then
  INTEGRITY="$(sqlite3 "$TMP" 'PRAGMA integrity_check;' 2>/dev/null || true)"
  TABLES="$(sqlite3 "$TMP" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';" 2>/dev/null || true)"
else
  fail "no sqlite runtime available for integrity check"
fi

if [[ "$INTEGRITY" != "ok" ]]; then
  fail "integrity_check failed: $INTEGRITY"
fi
if [[ "$TABLES" != "8" ]]; then
  fail "table count is $TABLES, expected 8"
fi

mv "$TMP" "$TARGET"
chmod 600 "$TARGET"
trap - EXIT
SIZE="$(du -h "$TARGET" | awk '{print $1}')"
log "info" "backup ok" ",\"file\":\"$TARGET\",\"size\":\"$SIZE\",\"tables\":8"

# 轮转：只删本目录里超过 RETENTION_DAYS 的备份，不碰其它文件。
while IFS= read -r old; do
  [[ -n "$old" ]] || continue
  log "info" "backup rotated" ",\"file\":\"$old\""
  rm -f "$old"
done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'relation-*.sqlite' -mtime +"$RETENTION_DAYS" -print 2>/dev/null || true)

exit 0
