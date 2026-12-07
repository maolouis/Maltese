#!/usr/bin/env bash
#
# 打一个可 scp 到腾讯云的最小运行包（T-31 / S5）：
#   bash deploy/make-bundle.sh
#   # 产物：dist/maltese-relation-<UTC 时间>.tar.gz
#
# 包里只有运行所需文件（server/src/migrations/deploy + package.json/README/tsconfig），
# 不含 node_modules、测试、spike、dist 与任何本地数据。
#
# 服务器上：
#   tar xzf maltese-relation-*.tar.gz -C /tmp/maltese-relation
#   cd /tmp/maltese-relation && sudo bash deploy/setup-ubuntu.sh install

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NAME="${1:-maltese-relation-$(date -u +%Y%m%d-%H%M%S)}"
OUT_DIR="${OUT_DIR:-dist}"

mkdir -p "$OUT_DIR"

tar \
  --exclude='node_modules' \
  --exclude='.tmp-*' \
  --exclude='dist' \
  -czf "$OUT_DIR/$NAME.tar.gz" \
  server src migrations deploy package.json README.md tsconfig.json

printf 'created %s (%s)\n' "$OUT_DIR/$NAME.tar.gz" "$(du -h "$OUT_DIR/$NAME.tar.gz" | awk '{print $1}')"
