#!/usr/bin/env bash
#
# 单命令安装/运维脚本（Ubuntu 22.04/24.04，T-31 / S5 + S9，T-70 升级）。
#
# 用法（在服务器上、仓库或解压后的 relation-worker 目录里）：
#   sudo bash deploy/setup-ubuntu.sh install
#   sudo bash deploy/setup-ubuntu.sh status
#   sudo bash deploy/setup-ubuntu.sh doctor
#   sudo bash deploy/setup-ubuntu.sh restart
#   sudo bash deploy/setup-ubuntu.sh stop
#   sudo bash deploy/setup-ubuntu.sh start
#   sudo bash deploy/setup-ubuntu.sh backup
#   sudo bash deploy/setup-ubuntu.sh rollback
#   sudo bash deploy/setup-ubuntu.sh uninstall
#
# install 会：
#   1) 校验 Node >= 22.18、node:sqlite、TS type-stripping（缺失时默认用 NodeSource 装 24）；
#   2) 创建 maltese 用户、/opt/maltese-relation、/var/lib/maltese-relation；
#   3) 把当前源码的 server/src/migrations/deploy 复制到 /opt/maltese-relation；
#      老版本目录保留为 /opt/maltese-relation.prev 供 rollback；
#   4) 生成 /etc/maltese-relation.env（600，首次安装自动生成 8 位引导码并只打印一次）；
#      在停止线上服务前先用 staged server/config.ts 对 env 做预检（ConfigError 直接安全退出，不动现有服务）；
#   5) 安装 systemd 单元、备份 cron，启动并等待 /health 与 /readyz，随后自动执行只读 doctor 检查。
#
# doctor 会（只读，不写库）：
#   - 以 readOnly 打开 SQLite 检查 PRAGMA user_version=5、表数 >= 26、关键表与 tombstone_floor_seq 列、
#     PRAGMA foreign_key_check、PRAGMA integrity_check；
#   - 检查 env 的 HOST / TRUST_PROXY / TLS 回环硬约束（非回环明文或 TRUST_PROXY 非回环打印 ConfigError 原因与反代指引）、
#     ACCOUNT_V2_REGISTER_ENABLED=1 醒目警告、账号 v2 开关状态；
#   - curl 本机 127.0.0.1:<PORT>/readyz 必须为 200（隔离离线演练可用 DOCTOR_SKIP_HTTP=1）。
#
# rollback 会：
#   - 先只读比较当前 DB `PRAGMA user_version` 与 `${APP_DIR}.prev/server/sqlite-d1.ts` 的 `SCHEMA_VERSION`；
#   - 若 DB user_version 高于旧代码支持上限，拒绝「只回代码不回 DB」并打印 Level 2 完整回滚指引（绝不删数据、绝不改 user_version）。
#
# 不会修改版本号、不会 push、不会删除数据库。

set -Eeuo pipefail

# Ubuntu 24.04 上避免 apt 的 needrestart 等交互提示卡住一键安装。
export DEBIAN_FRONTEND=noninteractive

SERVICE="${SERVICE:-maltese-relation}"
APP_DIR="${APP_DIR:-/opt/maltese-relation}"
DATA_DIR="${DATA_DIR:-/var/lib/maltese-relation}"
ENV_FILE="${ENV_FILE:-/etc/maltese-relation.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/maltese-relation}"
AUTO_INSTALL_NODE="${AUTO_INSTALL_NODE:-1}"
NODE_MIN_MAJOR="${NODE_MIN_MAJOR:-22}"
NODE_MIN_MINOR="${NODE_MIN_MINOR:-18}"
export NODE_MIN_MAJOR NODE_MIN_MINOR

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

log() { printf '[setup] %s\n' "$*"; }
die() { printf '[setup] ERROR: %s\n' "$*" >&2; exit 1; }

trap 'printf "[setup] failed at line %s: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR

require_root() {
  [[ "$(id -u)" -eq 0 ]] || die "请用 sudo/root 运行：sudo bash deploy/setup-ubuntu.sh <action>"
}

node_version_ok() {
  "$1" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    const needMajor = Number(process.env.NODE_MIN_MAJOR);
    const needMinor = Number(process.env.NODE_MIN_MINOR);
    process.exit(major > needMajor || (major === needMajor && minor >= needMinor) ? 0 : 1);
  ' >/dev/null 2>&1
}

node_sqlite_ok() {
  "$1" --disable-warning=ExperimentalWarning -e 'require("node:sqlite")' >/dev/null 2>&1
}

node_strip_ok() {
  [[ "$("$1" -p "process.features.typescript ?? ''" 2>/dev/null)" == "strip" ]]
}

node_ready() {
  node_version_ok "$1" && node_sqlite_ok "$1" && node_strip_ok "$1"
}

resolve_node() {
  local candidate
  if [[ -n "${DOCTOR_NODE_BIN:-}" ]] && [[ -x "${DOCTOR_NODE_BIN}" || "${DOCTOR_NODE_BIN}" == "node" ]]; then
    printf '%s' "${DOCTOR_NODE_BIN}"
    return 0
  fi
  # 优先系统路径：systemd 单元开了 ProtectHome=true，/root 或 /home 下的 nvm Node
  # 对 maltese 用户不可执行。
  for candidate in /usr/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]] && node_ready "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  candidate="$(command -v node 2>/dev/null || true)"
  if [[ -n "$candidate" ]] && node_ready "$candidate"; then
    printf '%s' "$candidate"
    return 0
  fi
  return 1
}

node_path_usable_by_service() {
  case "$1" in
    /root/* | /home/*) return 1 ;;
    *) return 0 ;;
  esac
}

install_node() {
  [[ "$AUTO_INSTALL_NODE" == "1" ]] || return 1
  log "未找到满足 Node >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 的运行时，尝试通过 NodeSource 安装 Node 24"
  apt-get update -y
  apt-get install -y curl ca-certificates
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
}

env_get() {
  local key="$1"
  grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}

is_loopback_host_name() {
  local h="${1:-127.0.0.1}"
  [[ "$h" == "127.0.0.1" || "$h" == "::1" || "$h" == "localhost" ]]
}

port_from_env() {
  local port
  port="$(env_get PORT)"
  printf '%s' "${port:-8787}"
}

wait_ready() {
  local port="$1"
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/health" >/dev/null 2>&1 \
      && curl -fsS --max-time 2 "http://127.0.0.1:${port}/readyz" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

preflight_config_check() {
  local node_bin="$1" config_ts="$2" env_file="$3"
  "$node_bin" --disable-warning=ExperimentalWarning --input-type=module - "$config_ts" "$env_file" <<'NODE'
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const [configTs, envFile] = process.argv.slice(2);
const env = {};
for (const rawLine of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) continue;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
  if (!m) continue;
  let value = m[2];
  if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
    value = value.slice(1, -1);
  }
  env[m[1]] = value;
}
try {
  const mod = await import(pathToFileURL(configTs).href);
  mod.loadConfig(env);
  process.stdout.write("[setup] env 配置预检通过（loadConfig 未抛 ConfigError）\n");
} catch (err) {
  const field = err && err.field ? ` [field=${err.field}]` : "";
  process.stderr.write(`[setup] ConfigError 配置预检失败${field}: ${err?.message ?? "invalid configuration"}\n`);
  process.exit(1);
}
NODE
}

run_db_checks() {
  local node_bin="$1" db_path="$2" expected_uv="${3:-5}"
  [[ -f "$db_path" ]] || { log "doctor DB: 数据库文件不存在 $db_path"; return 1; }
  "$node_bin" --disable-warning=ExperimentalWarning --input-type=module - "$db_path" "$expected_uv" <<'NODE'
import { DatabaseSync } from "node:sqlite";
const [dbPath, expectedRaw] = process.argv.slice(2);
const expectedUv = Number(expectedRaw);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
const uv = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
const tableCount = Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()?.n ?? 0);
const required = ["accounts", "devices", "account_credentials", "sync_items", "sync_ops", "sync_state"];
const placeholders = required.map(() => "?").join(",");
const present = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${placeholders})`).all(...required).map((r) => String(r.name)));
const missing = required.filter((t) => !present.has(t));
const stateCols = db.prepare("PRAGMA table_info(sync_state)").all().map((r) => String(r.name));
const hasFloorCol = stateCols.includes("tombstone_floor_seq");
const fkErrors = db.prepare("PRAGMA foreign_key_check").all().length;
const integrityRows = db.prepare("PRAGMA integrity_check").all();
const integrityOk = integrityRows.length === 1 && String(integrityRows[0]?.integrity_check) === "ok";
const accountCount = Number(db.prepare("SELECT COUNT(*) AS n FROM accounts").get()?.n ?? 0);
db.close();
const problems = [];
if (uv !== expectedUv) problems.push(`user_version=${uv}（期望 ${expectedUv}）`);
if (tableCount < 26) problems.push(`表数=${tableCount}（期望 >= 26）`);
if (missing.length > 0) problems.push(`缺少关键表：${missing.join(",")}`);
if (!hasFloorCol) problems.push("sync_state 缺少 tombstone_floor_seq 列");
if (fkErrors !== 0) problems.push(`foreign_key_check 违规数=${fkErrors}`);
if (!integrityOk) problems.push("PRAGMA integrity_check 非 ok");
process.stdout.write(`[setup] doctor DB: user_version=${uv}, tables=${tableCount}, accounts=${accountCount}, integrity=${integrityOk ? "ok" : "failed"}, fk_errors=${fkErrors}, missing=${missing.length}\n`);
if (problems.length > 0) {
  process.stderr.write(`[setup] doctor DB 失败：${problems.join("；")}\n`);
  process.exit(1);
}
NODE
}

doctor_main() {
  # doctor 全程只读（DB readOnly + 本地 HTTP GET），不强制 root（权限不足时系统会报错提示用 sudo）。
  local node_bin
  node_bin="$(resolve_node)" || node_bin="$(command -v node || true)"
  [[ -n "$node_bin" ]] || die "找不到 Node 运行时，无法执行 doctor"

  local fail_flag=0
  if ! run_db_checks "$node_bin" "${DATA_DIR}/relation.sqlite" "5"; then
    fail_flag=1
  fi

  local host trust tls_cert tls_key accts reg sync_flag chat_flag port
  host="$(env_get HOST)"; host="${host:-127.0.0.1}"
  trust="$(env_get TRUST_PROXY)"; trust="$(printf '%s' "$trust" | tr '[:upper:]' '[:lower:]')"
  tls_cert="$(env_get TLS_CERT_PATH)"
  tls_key="$(env_get TLS_KEY_PATH)"
  accts="$(env_get ACCOUNT_V2_ENABLED)"
  reg="$(env_get ACCOUNT_V2_REGISTER_ENABLED)"
  sync_flag="$(env_get SYNC_ENABLED)"
  chat_flag="$(env_get CHAT_RELAY_ENABLED)"
  port="$(port_from_env)"

  log "doctor env: HOST=$host PORT=$port TRUST_PROXY=${trust:-0} ACCOUNT_V2_ENABLED=${accts:-未设置} ACCOUNT_V2_REGISTER_ENABLED=${reg:-0(默认关闭)} SYNC_ENABLED=${sync_flag:-1} CHAT_RELAY_ENABLED=${chat_flag:-1}"

  if ! is_loopback_host_name "$host"; then
    if [[ "$trust" == "1" || "$trust" == "true" ]]; then
      log "doctor ERROR [ConfigError TRUST_PROXY]: TRUST_PROXY=1 时要求回环监听（requires a loopback-only listener behind a trusted proxy）；当前 HOST=$host 非回环，服务端将拒绝启动（ConfigError）"
      fail_flag=1
    fi
    if [[ -z "$tls_cert" || -z "$tls_key" ]]; then
      log "doctor ERROR [ConfigError HOST]: 未配置 TLS 证书时明文 HTTP 强制回环监听（plaintext HTTP requires a loopback-only listener）；当前 HOST=$host 非回环，服务端将拒绝启动（ConfigError）"
      log "修复指引：保持 HOST=127.0.0.1，让 Nginx/Caddy 监听公网地址再反代到 http://127.0.0.1:${port}："
      log "  1) Nginx 用 proxy_set_header X-Forwarded-For \$remote_addr;（覆盖而非追加外部伪造 XFF），并设 TRUST_PROXY=1；"
      log "  2) 若内测临时反代公网 0.0.0.0:8787（对应客户端 http://119.91.31.134:8787），Node 须把 PORT 改为 18787 等空闲回环端口避免 8787 端口冲突；"
      log "  3) 腾讯云安全组 8787 入站来源只填内测成员公网 IP 白名单，禁止 0.0.0.0/0 长期暴露明文。"
      fail_flag=1
    fi
  fi

  if [[ "$reg" == "1" || "$reg" == "true" ]]; then
    log "doctor 醒目警告：ACCOUNT_V2_REGISTER_ENABLED=1 —— 公网密码注册当前已开放，存在免邀请抢注风险！内测强烈建议设回 0，并改用 node ${APP_DIR}/server/tools/provision-account.mjs --name \"<名字>\" 离线预置账号。"
  fi

  if [[ "$accts" != "1" && "$accts" != "true" ]]; then
    log "doctor 警告：ACCOUNT_V2_ENABLED 未开启（当前 '${accts:-未设置}'），/v2/auth/* 将返回 503 accounts_disabled，桌面与 Android 的密码登录/同步无法使用；需要账号同步时请设为 1 并重启。"
  fi

  if [[ "${DOCTOR_SKIP_HTTP:-0}" != "1" ]]; then
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${port}/readyz" 2>/dev/null || true)"
    if [[ "$code" == "200" ]]; then
      log "doctor HTTP: http://127.0.0.1:${port}/readyz -> 200 OK"
    else
      log "doctor ERROR: http://127.0.0.1:${port}/readyz 返回 '$code'（期望 200），请检查 systemctl status ${SERVICE} 与 journalctl"
      fail_flag=1
    fi
  else
    log "doctor HTTP: 已按 DOCTOR_SKIP_HTTP=1 跳过（仅限离线隔离演练）"
  fi

  if (( fail_flag != 0 )); then
    log "doctor 未通过（详见上方 ERROR/WARN）。本检查未修改数据库、代码或配置。"
    return 1
  fi
  log "doctor 通过：数据库 user_version=5、26+ 表、完整性/外键正常，env 监听配置合法。"
  return 0
}

action_doctor() {
  doctor_main
}

install_unit() {
  local node_bin="$1"
  install -m 644 "$APP_DIR/deploy/maltese-relation.service" "/etc/systemd/system/${SERVICE}.service"
  sed -i "s|^ExecStartPre=/usr/bin/node|ExecStartPre=${node_bin}|" "/etc/systemd/system/${SERVICE}.service"
  sed -i "s|^ExecStart=/usr/bin/node|ExecStart=${node_bin}|" "/etc/systemd/system/${SERVICE}.service"
}

install_cron() {
  local cron_src="$APP_DIR/deploy/maltese-relation.cron.example"
  local cron_dst="/etc/cron.d/${SERVICE}-backup"
  install -d -m 700 "$BACKUP_DIR"
  touch /var/log/maltese-relation-backup.log
  chmod 600 /var/log/maltese-relation-backup.log
  sed \
    -e "s|/opt/maltese-relation|${APP_DIR}|g" \
    -e "s|/var/lib/maltese-relation/relation.sqlite|${DATA_DIR}/relation.sqlite|g" \
    -e "s|/var/backups/maltese-relation|${BACKUP_DIR}|g" \
    "$cron_src" > "$cron_dst"
  chmod 644 "$cron_dst"
}

configure_firewall() {
  local port="$1"
  local host
  host="$(env_get HOST)"; host="${host:-127.0.0.1}"
  if is_loopback_host_name "$host"; then
    log "HOST=$host 仅本机回环监听，后端端口无需在 ufw 或腾讯云安全组直接对公网放行；公网访问请由 Nginx/Caddy 反代监听并在安全组配置来源白名单。"
    return 0
  fi
  if ! command -v ufw >/dev/null 2>&1; then
    log "未安装 ufw，跳过自动放行（如启用防火墙请手动放行 ${port}/tcp 且限制来源 IP）"
    return 0
  fi
  # 只在 ufw 已经启用时追加规则；不自动 enable，避免把 SSH 一起锁死。
  if ufw status 2>/dev/null | grep -q 'Status: active'; then
    if ! ufw allow "${port}/tcp" >/dev/null 2>&1; then
      die "ufw 已启用但放行 ${port}/tcp 失败；请手动执行：ufw allow ${port}/tcp"
    fi
    log "ufw 已启用：已放行 ${port}/tcp（请同时配合腾讯云安全组限制来源 IP）"
  else
    log "ufw 未启用，跳过自动放行（enable 前请先放行 SSH 22 与必要端口）"
  fi
}

action_install() {
  require_root
  command -v systemctl >/dev/null 2>&1 || die "系统没有 systemd"

  apt-get install -y curl ca-certificates >/dev/null 2>&1 || true
  command -v curl >/dev/null 2>&1 || die "curl 安装失败；请先 apt-get install -y curl ca-certificates"

  local node_bin
  if ! node_bin="$(resolve_node)"; then
    install_node || true
    node_bin="$(resolve_node)" || die "Node >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 不可用；请手动安装 Node 24 LTS 后重跑"
  fi
  node_path_usable_by_service "$node_bin" || die "Node 位于 $node_bin；systemd 的 ProtectHome=true 会阻止 maltese 用户执行，请装到 /usr/bin 或 /usr/local/bin"
  log "Node: $node_bin ($("$node_bin" -v))，node:sqlite/type-stripping 校验通过"

  if ! getent group maltese >/dev/null 2>&1; then
    groupadd --system maltese
  fi
  if ! id maltese >/dev/null 2>&1; then
    adduser --system --home "$APP_DIR" --shell /usr/sbin/nologin --ingroup maltese maltese
  fi

  install -d -o maltese -g maltese -m 750 "$APP_DIR"
  install -d -o maltese -g maltese -m 700 "$DATA_DIR"

  local stage="${APP_DIR}.new"
  rm -rf "$stage"
  install -d -o maltese -g maltese -m 750 "$stage"
  local item
  for item in server src migrations deploy package.json README.md; do
    [[ -e "$SRC_ROOT/$item" ]] || die "源码缺少 $item（请在 relation-worker 目录运行）"
    cp -a "$SRC_ROOT/$item" "$stage/"
  done
  [[ -f "$stage/server/tools/provision-account.mjs" ]] || die "缺少 server/tools/provision-account.mjs"
  chown -R maltese:maltese "$stage"
  chmod -R a+rX "$stage"
  chmod +x "$stage/deploy/"*.sh 2>/dev/null || true
  chmod +x "$stage/server/tools/provision-account.mjs" 2>/dev/null || true

  # 先准备 env 并做配置预检，通过后才停线上服务、替换代码目录（升级安全关键顺序）。
  local bootstrap_printed=""
  local bootstrap_code=""
  if [[ ! -f "$ENV_FILE" ]]; then
    install -m 600 -o root -g root "$stage/deploy/maltese-relation.env.example" "$ENV_FILE"
    bootstrap_code="$(shuf -i 10000000-99999999 -n 1)"
    sed -i "s|^BOOTSTRAP_INVITE_CODE=.*|BOOTSTRAP_INVITE_CODE=${bootstrap_code}|" "$ENV_FILE"
    bootstrap_printed="1"
    log "已生成 $ENV_FILE（600）"
  else
    chmod 600 "$ENV_FILE"
    log "保留现有 $ENV_FILE（如需轮换引导码或调整开关请手动编辑）"
    local old_accts old_reg old_host
    old_accts="$(env_get ACCOUNT_V2_ENABLED)"
    old_reg="$(env_get ACCOUNT_V2_REGISTER_ENABLED)"
    old_host="$(env_get HOST)"
    if [[ -z "$old_accts" || "$old_accts" == "0" ]]; then
      log "WARN 升级 env 警告：现有 $ENV_FILE 未开启 ACCOUNT_V2_ENABLED=1，/v2/auth/* 将返回 503 accounts_disabled，桌面/Android 密码登录不可用。若需待办同步请在 $ENV_FILE 中加入 ACCOUNT_V2_ENABLED=1（公网注册开关 ACCOUNT_V2_REGISTER_ENABLED 默认关闭，保持 0 即可）。"
    fi
    if [[ "$old_reg" == "1" ]]; then
      log "WARN 升级 env 警告：现有 $ENV_FILE 中 ACCOUNT_V2_REGISTER_ENABLED=1（公网密码注册开放）；内测建议改为 0 并用 provision-account.mjs 预置账号。"
    fi
    if ! is_loopback_host_name "${old_host:-127.0.0.1}"; then
      log "WARN 升级 env 警告：现有 $ENV_FILE 中 HOST=${old_host} 非回环；T-70 起未配 TLS 或 TRUST_PROXY=1 非回环将被 ConfigError 拒绝启动（下方预检会拦截，旧服务不受影响）。请改 HOST=127.0.0.1 并配置 Nginx/Caddy 反代。"
    fi
  fi

  if ! preflight_config_check "$node_bin" "$stage/server/config.ts" "$ENV_FILE"; then
    rm -rf "$stage"
    die "env 配置预检未通过（ConfigError），已在停止服务与替换代码前安全中止；当前运行中的服务、代码和数据库均未受影响。请按上方 ConfigError 提示修正 $ENV_FILE（内测公网访问请用 HOST=127.0.0.1 + Nginx/Caddy 反代）后重跑 install。"
  fi

  if systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
    log "停止正在运行的 $SERVICE，准备替换代码"
    systemctl stop "$SERVICE"
  fi

  if [[ -d "$APP_DIR" ]]; then
    if [[ -f "$APP_DIR/server/main.ts" ]]; then
      rm -rf "${APP_DIR}.prev"
      mv "$APP_DIR" "${APP_DIR}.prev"
    else
      # 首次安装时 adduser 可能已经建了空的 home 目录；保留非空目录以防误删。
      rmdir "$APP_DIR" 2>/dev/null || mv "$APP_DIR" "${APP_DIR}.prev"
    fi
  fi
  mv "$stage" "$APP_DIR"

  local port
  port="$(port_from_env)"

  install_unit "$node_bin"
  install_cron
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null
  systemctl restart "$SERVICE"

  if ! wait_ready "$port"; then
    log "启动后 30 秒内 /health 或 /readyz 未就绪，最近日志："
    journalctl -u "$SERVICE" -n 40 --no-pager || true
    die "部署失败（服务未就绪）。未改动/删除数据库；若数据库 user_version 未变可执行 sudo bash $APP_DIR/deploy/setup-ubuntu.sh rollback 回滚代码，否则见 runbook Level 2。"
  fi

  if ! doctor_main; then
    die "服务已就绪但 doctor 只读检查未通过。未删除/改动数据库；请查看上方 ERROR/WARN（若 user_version 未变可用 rollback 回代码，若已升 v5 需按 runbook Level 0/Level 2 处置）。"
  fi

  configure_firewall "$port"

  log "部署成功：systemd $SERVICE 正在监听回环 127.0.0.1:${port}（外网访问请经 Nginx/Caddy 反代）"
  log "本机验证：curl -fsS http://127.0.0.1:${port}/health && curl -fsS http://127.0.0.1:${port}/readyz"
  if [[ -n "$bootstrap_printed" ]]; then
    log "首账号引导码（只显示这一次）：${bootstrap_code}"
    log "拿到首账号后：编辑 $ENV_FILE 删除 BOOTSTRAP_INVITE_CODE，再 sudo systemctl restart $SERVICE"
  fi
  log "内测离线建号（ACCOUNT_V2_REGISTER_ENABLED=0 默认关闭时推荐）：sudo node $APP_DIR/server/tools/provision-account.mjs --name \"<名字>\""
  log "若使用内测临时公网 http://119.91.31.134:8787：请由 Nginx 反代并将腾讯云安全组 8787 来源限制为白名单 IP（切勿 0.0.0.0/0 长期开放）。"
  log "日常命令：sudo bash $APP_DIR/deploy/setup-ubuntu.sh status|doctor|restart|backup|rollback"
}

action_status() {
  require_root
  systemctl status "$SERVICE" --no-pager || true
  local port
  port="$(port_from_env)"
  log "--- /health ---"
  curl -fsS --max-time 5 "http://127.0.0.1:${port}/health" || true
  printf '\n'
  log "--- /readyz ---"
  curl -fsS --max-time 5 "http://127.0.0.1:${port}/readyz" || true
  printf '\n'
  ss -lntp 2>/dev/null | grep ":${port}" || true
  log "--- 最近 20 行日志 ---"
  journalctl -u "$SERVICE" -n 20 --no-pager || true
}

action_restart() {
  require_root
  systemctl restart "$SERVICE"
  local port
  port="$(port_from_env)"
  wait_ready "$port" || die "重启后未就绪；journalctl -u $SERVICE -n 40"
  log "已重启并就绪：127.0.0.1:${port}"
}

action_start() {
  require_root
  systemctl start "$SERVICE"
  local port
  port="$(port_from_env)"
  wait_ready "$port" || die "启动后未就绪；journalctl -u $SERVICE -n 40"
  log "已启动并就绪"
}

action_stop() {
  require_root
  systemctl stop "$SERVICE"
  log "已停止 $SERVICE（已提交数据不丢；WAL 会在下次启动恢复）"
}

action_backup() {
  require_root
  DB_PATH="${DATA_DIR}/relation.sqlite" \
    BACKUP_DIR="$BACKUP_DIR" \
    /bin/bash "$APP_DIR/deploy/backup.sh"
}

schema_version_of_code() {
  local file="$1" sv
  sv="$(grep -E 'SCHEMA_VERSION[[:space:]]*=' "$file" 2>/dev/null | head -n 1 | grep -oE '[0-9]+' | head -n 1 || true)"
  printf '%s' "${sv:-1}"
}

db_user_version_readonly() {
  local node_bin="$1" db_path="$2"
  [[ -f "$db_path" ]] || { printf '0'; return 0; }
  "$node_bin" --disable-warning=ExperimentalWarning --input-type=module - "$db_path" <<'NODE'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const uv = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
db.close();
process.stdout.write(String(uv));
NODE
}

action_rollback() {
  require_root
  [[ -d "${APP_DIR}.prev" ]] || die "没有 ${APP_DIR}.prev，无法回滚"
  [[ -n "$DATA_DIR" && "$DATA_DIR" != "/" ]] || die "DATA_DIR 配置异常，拒绝执行"

  local node_bin
  node_bin="$(resolve_node)" || die "Node >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 不可用；无法执行回滚前数据库版本检查"
  node_path_usable_by_service "$node_bin" || die "Node 位于 $node_bin；systemd 无法执行，请装到 /usr/bin 或 /usr/local/bin"

  # 只读检查 DB user_version 与 .prev 代码支持的最大 SCHEMA_VERSION（单向门保护）。
  local cur_uv prev_uv
  cur_uv="$(db_user_version_readonly "$node_bin" "${DATA_DIR}/relation.sqlite")"
  prev_uv="$(schema_version_of_code "${APP_DIR}.prev/server/sqlite-d1.ts")"
  log "回滚预检：当前 DB PRAGMA user_version=${cur_uv}，.prev 代码支持 SCHEMA_VERSION=${prev_uv}"

  if (( cur_uv > prev_uv )); then
    log "拒绝执行「只回代码不回 DB」：数据库 user_version=${cur_uv} 高于 .prev 代码支持的 SCHEMA_VERSION=${prev_uv}。服务端对 user_version 高于 SCHEMA_VERSION 的数据库会拒绝启动（单向门保护），强行回代码会导致服务反复重启失败。"
    log "本次安全退出：服务未被停止、代码未替换、数据库未做任何修改。"
    log "如需完整回滚，请按 docs/t31-tencent-server-runbook.md Level 2 流程（停机 + 代码/环境/升级前冷备 DB 三者一致回滚）操作："
    log "  1) 老板确认维护窗口与数据丢失范围（回滚到升级前冷备会丢失升级后新写入的账号/关系/待办变更）；"
    log "  2) sudo systemctl stop ${SERVICE}"
    log "  3) 冷备当前现场：sudo cp -a ${DATA_DIR} \"${DATA_DIR}.before-level2-\$(date +%s)\"（停机后 SQLite 已干净落盘；另保留 ${APP_DIR} 当前代码）"
    log "  4) 从升级前整目录冷备恢复旧版 DB（及 -wal/-shm 清理）与旧版代码目录、旧版 env（不要手工把 user_version 改小，必须连同旧 schema 一起恢复）"
    log "  5) sudo systemctl start ${SERVICE}，再执行本机 /readyz 200 与登录验收。"
    exit 1
  fi

  systemctl stop "$SERVICE" 2>/dev/null || true
  rm -rf "${APP_DIR}.failed"
  mv "$APP_DIR" "${APP_DIR}.failed"
  mv "${APP_DIR}.prev" "$APP_DIR"

  install_unit "$node_bin"
  install_cron
  systemctl daemon-reload
  systemctl restart "$SERVICE"

  local port
  port="$(port_from_env)"
  if ! wait_ready "$port"; then
    log "回滚版本未就绪，自动换回："
    systemctl stop "$SERVICE" 2>/dev/null || true
    mv "$APP_DIR" "${APP_DIR}.prev"
    mv "${APP_DIR}.failed" "$APP_DIR"
    install_unit "$node_bin"
    systemctl restart "$SERVICE"
    die "回滚失败，已恢复原版本；请检查 journalctl -u $SERVICE"
  fi
  log "回滚成功：已回到 ${APP_DIR}.prev 的上一版本，/readyz 200（数据库全程未删改）"
}

action_uninstall() {
  require_root
  systemctl disable --now "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE}.service" "/etc/cron.d/${SERVICE}-backup"
  systemctl daemon-reload
  log "已移除 systemd/cron；保留 $APP_DIR、$DATA_DIR、$ENV_FILE 与备份（不删数据）"
}

usage() {
  sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

action="${1:-}"
case "$action" in
  install) action_install ;;
  status) action_status ;;
  doctor) action_doctor ;;
  restart) action_restart ;;
  start) action_start ;;
  stop) action_stop ;;
  backup) action_backup ;;
  rollback) action_rollback ;;
  uninstall) action_uninstall ;;
  *) usage; exit 1 ;;
esac
