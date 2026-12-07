#!/usr/bin/env bash
#
# 单命令安装/运维脚本（Ubuntu 22.04/24.04，T-31 / S5 + S9）。
#
# 用法（在服务器上、仓库或解压后的 relation-worker 目录里）：
#   sudo bash deploy/setup-ubuntu.sh install
#   sudo bash deploy/setup-ubuntu.sh status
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
#   5) 安装 systemd 单元、备份 cron，启动并等待 /health 与 /readyz。
#
# 不会修改版本号、不会 push、不会删除数据库或 node_modules。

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
  "$1" -e 'require("node:sqlite")' >/dev/null 2>&1
}

node_strip_ok() {
  [[ "$("$1" -p "process.features.typescript ?? ''" 2>/dev/null)" == "strip" ]]
}

node_ready() {
  node_version_ok "$1" && node_sqlite_ok "$1" && node_strip_ok "$1"
}

resolve_node() {
  local candidate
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

port_from_env() {
  local port
  port="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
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
  if ! command -v ufw >/dev/null 2>&1; then
    log "未安装 ufw，跳过自动放行（如启用防火墙请手动放行 ${port}/tcp）"
    return 0
  fi
  # 只在 ufw 已经启用时追加规则；不自动 enable，避免把 SSH 一起锁死。
  if ufw status 2>/dev/null | grep -q 'Status: active'; then
    if ! ufw allow "${port}/tcp" >/dev/null 2>&1; then
      die "ufw 已启用但放行 ${port}/tcp 失败；请手动执行：ufw allow ${port}/tcp"
    fi
    log "ufw 已启用：已放行 ${port}/tcp"
  else
    log "ufw 未启用，跳过自动放行（enable 前请先放行 SSH 22 与 ${port}/tcp）"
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

  if systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
    log "停止正在运行的 $SERVICE，准备替换代码"
    systemctl stop "$SERVICE"
  fi

  local stage="${APP_DIR}.new"
  rm -rf "$stage"
  install -d -o maltese -g maltese -m 750 "$stage"
  local item
  for item in server src migrations deploy package.json README.md; do
    [[ -e "$SRC_ROOT/$item" ]] || die "源码缺少 $item（请在 relation-worker 目录运行）"
    cp -a "$SRC_ROOT/$item" "$stage/"
  done
  chown -R maltese:maltese "$stage"
  chmod -R a+rX "$stage"
  chmod +x "$stage/deploy/"*.sh 2>/dev/null || true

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

  local bootstrap_printed=""
  local bootstrap_code=""
  if [[ ! -f "$ENV_FILE" ]]; then
    install -m 600 -o root -g root "$APP_DIR/deploy/maltese-relation.env.example" "$ENV_FILE"
    bootstrap_code="$(shuf -i 10000000-99999999 -n 1)"
    sed -i "s|^BOOTSTRAP_INVITE_CODE=.*|BOOTSTRAP_INVITE_CODE=${bootstrap_code}|" "$ENV_FILE"
    bootstrap_printed="1"
    log "已生成 $ENV_FILE（600）"
  else
    chmod 600 "$ENV_FILE"
    log "保留现有 $ENV_FILE（如需轮换引导码请手动编辑）"
  fi

  local port
  port="$(port_from_env)"
  configure_firewall "$port"

  install_unit "$node_bin"
  install_cron
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null
  systemctl restart "$SERVICE"

  if ! wait_ready "$port"; then
    log "启动后 30 秒内 /health 或 /readyz 未就绪，最近日志："
    journalctl -u "$SERVICE" -n 40 --no-pager || true
    die "部署失败；可执行 sudo bash $APP_DIR/deploy/setup-ubuntu.sh rollback 回滚"
  fi

  log "部署成功：systemd $SERVICE 正在监听 127.0.0.1:${port}"
  log "本机验证：curl -fsS http://127.0.0.1:${port}/health && curl -fsS http://127.0.0.1:${port}/readyz"
  if [[ -n "$bootstrap_printed" ]]; then
    log "首账号引导码（只显示这一次）：${bootstrap_code}"
    log "拿到首账号后：编辑 $ENV_FILE 删除 BOOTSTRAP_INVITE_CODE，再 sudo systemctl restart $SERVICE"
  fi
  log "腾讯云控制台需放行入站 TCP:${port}；外网验证 http://119.91.31.134:${port}/health"
  log "日常命令：sudo bash $APP_DIR/deploy/setup-ubuntu.sh status|restart|backup|rollback"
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

action_rollback() {
  require_root
  [[ -d "${APP_DIR}.prev" ]] || die "没有 ${APP_DIR}.prev，无法回滚"

  systemctl stop "$SERVICE" 2>/dev/null || true
  rm -rf "${APP_DIR}.failed"
  mv "$APP_DIR" "${APP_DIR}.failed"
  mv "${APP_DIR}.prev" "$APP_DIR"

  local node_bin
  node_bin="$(resolve_node)" || die "Node >= ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR} 不可用；无法执行回滚"
  node_path_usable_by_service "$node_bin" || die "Node 位于 $node_bin；systemd 无法执行，请装到 /usr/bin 或 /usr/local/bin"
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
  log "回滚成功：已回到 ${APP_DIR}.prev 的上一版本，/readyz 200"
}

action_uninstall() {
  require_root
  systemctl disable --now "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE}.service" "/etc/cron.d/${SERVICE}-backup"
  systemctl daemon-reload
  log "已移除 systemd/cron；保留 $APP_DIR、$DATA_DIR、$ENV_FILE 与备份（不删数据）"
}

usage() {
  sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

action="${1:-}"
case "$action" in
  install) action_install ;;
  status) action_status ;;
  restart) action_restart ;;
  start) action_start ;;
  stop) action_stop ;;
  backup) action_backup ;;
  rollback) action_rollback ;;
  uninstall) action_uninstall ;;
  *) usage; exit 1 ;;
esac
