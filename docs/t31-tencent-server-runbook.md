# T-31 腾讯云 Linux 服务端运维手册

适用对象：Maltese 2.0.9 关系插件（`relation-worker`）的腾讯云单机部署。
目标机器：`119.91.31.134:8787`（Ubuntu 22.04/24.04，20 人以内内测）。
当前口径：**内测阶段接受明文 HTTP**；客户端由 Rust 后端转发，另一条线并行开发。
本文只覆盖服务端与部署，不改客户端、不改根 `src/**` / `src-tauri/**` / 根 `package.json` / `Cargo.toml`。

> 一句话：在服务器上执行 `sudo bash deploy/setup-ubuntu.sh install`，
> 它会校验 Node、建用户/目录、装 systemd、启动服务并等待 `/readyz` 通过。
> 首次安装会生成并打印一次 8 位引导码；首个账号注册后必须删除它。

---

## 1. 拓扑与边界

```
Maltese 客户端（Rust 后端转发）
        │  HTTP（内测明文）
        ▼
腾讯云 Ubuntu 单机
  systemd: maltese-relation（User=maltese）
  node server/main.ts  ──►  SQLite  /var/lib/maltese-relation/relation.sqlite
        │                        （WAL，8 张表，PRAGMA user_version=1）
        └─ 监听 0.0.0.0:8787（安全组/防火墙只放行 8787）
```

- 单进程、零运行时 npm 依赖：只用 Node 内置 `node:sqlite` 与 `http`。
- 运行时要求：**Node ≥ 22.18**（`node:sqlite` + TypeScript type-stripping 均可用）；推荐 Node 24 LTS。
- 数据只有 8 张表：`accounts / devices / relations / relation_invites /
  presence_snapshots / rtc_sessions / rtc_signals / reminder_configs`。
  没有群聊表、没有聊天正文列；不要手工加表。
- 服务端口默认 `8787`；不要额外暴露数据库文件或调试端口。
- 明文 HTTP 只适用于 20 人内测：token 在链路上可见，禁止放到公网搜索、禁止截图外传。
  后续上 TLS 时再在前面挂可信反代，并把 `TRUST_PROXY=1`（当前直连必须为 `0`）。

---

## 2. 腾讯云控制台放行 TCP:8787（4 步）

CVM 云服务器与 Lighthouse 轻量应用服务器的入口名称不同，但都是同一件事：

1. 登录腾讯云控制台，进入目标实例（云服务器 → 实例，或轻量应用服务器 → 实例）。
2. 打开网络入口：
   - CVM：实例详情 → **安全组** → 入站规则；
   - Lighthouse：实例详情 → **防火墙**。
3. 添加入站规则：协议 **TCP**、端口 **8787**、来源按需（内测可先 `0.0.0.0/0`，更稳妥是只填内测成员公网 IP）、策略 **允许**。
4. 保存并等待生效，然后在服务器与本机各验一次：

```bash
# 服务器上应看到 0.0.0.0:8787
ss -lntp | grep 8787

# 你的电脑（不是服务器）应返回 200 JSON
curl -i --max-time 5 http://119.91.31.134:8787/health
```

注意：

- 如果服务器开了 `ufw`，不要直接 `ufw enable`；先把 SSH 22 和 8787 放行，否则会把自己关在门外。
  `setup-ubuntu.sh install` 只在 `ufw status` 已启用时自动 `ufw allow 8787/tcp`，不会替你 enable。
- 只放行 8787；不要放行 22 以外的管理端口给全网。
- 控制台规则保存后通常即时生效；若仍连不上，先看 `ss` 有没有监听，再看安全组/防火墙。

---

## 3. 首次部署（单命令）

### 3.1 前置

- Ubuntu 22.04/24.04，root 或有 sudo 的账号；目标机 `119.91.31.134` 已实测 Ubuntu 24.04.4 LTS；
- 1 核 1G 起，磁盘至少 10GB；
- 能访问 `deb.nodesource.com`（脚本缺 Node 时会自动装 Node 24）；不能访问就先手动装 Node 24 LTS；
- 不需要 `sqlite3` CLI：备份默认用 Node `node:sqlite` 的 `VACUUM INTO`，没有 sqlite3 也能跑。
- 不需要预装 pnpm/npm 依赖，服务端零运行时依赖。

### 3.2 方式 A：服务器上直接拉仓库

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone <你们的仓库地址> /tmp/maltese-t31-src
cd /tmp/maltese-t31-src/relation-worker
sudo bash deploy/setup-ubuntu.sh install
```

> 私有仓库请用服务器上已有的凭据；不要把 token 写进命令历史或本文档。

### 3.3 方式 B：本地打最小包再 scp（推荐给老板）

本地（装有 bash 的机器，在 `relation-worker` 目录）：

```bash
bash deploy/make-bundle.sh
# 产物：dist/maltese-relation-<UTC 时间>.tar.gz
scp dist/maltese-relation-*.tar.gz root@119.91.31.134:/tmp/
```

服务器：

```bash
sudo mkdir -p /tmp/maltese-relation
sudo tar xzf /tmp/maltese-relation-*.tar.gz -C /tmp/maltese-relation
cd /tmp/maltese-relation
sudo bash deploy/setup-ubuntu.sh install
```

Windows 没有 bash 时，把 `server/ src/ migrations/ deploy/ package.json README.md tsconfig.json`
这些文件打成一个 zip 传到服务器解压，效果相同；别把 `node_modules`、`tests`、`dist` 打进去。

### 3.4 install 做了什么

1. 校验 `node -v ≥ 22.18`、`require("node:sqlite")`、`process.features.typescript === "strip"`；
   缺 Node 时默认用 NodeSource 装 24（`AUTO_INSTALL_NODE=0` 可禁用自动安装）。
2. 创建系统用户 `maltese`（非 root、nologin），目录：
   - 代码：`/opt/maltese-relation`（750，属主 maltese）
   - 数据：`/var/lib/maltese-relation`（700，属主 maltese）
   - 配置：`/etc/maltese-relation.env`（600，root）
   - 备份：`/var/backups/maltese-relation`（700，root）
3. 老版本代码保留为 `/opt/maltese-relation.prev`，供 `rollback` 用；不碰数据库。
4. 安装 `maltese-relation.service` 与 `/etc/cron.d/maltese-relation-backup`，`enable --now`。
5. 首次安装生成 8 位 `BOOTSTRAP_INVITE_CODE` 并**只打印一次**；已有 env 则保留原值。
6. 如果 `ufw` 已经启用，自动执行 `ufw allow <PORT>/tcp`（默认 8787）；**不会自动 `ufw enable`**，避免锁死 SSH。
7. 最多等 30 秒，`/health` 与 `/readyz` 都 200 才算成功；失败会打印最近 journal 并提示回滚。

成功输出示例（关键行）：

```
[setup] Node: /usr/bin/node (v24.x)，node:sqlite/type-stripping 校验通过
[setup] 部署成功：systemd maltese-relation 正在监听 127.0.0.1:8787
[setup] 本机验证：curl -fsS http://127.0.0.1:8787/health && curl -fsS http://127.0.0.1:8787/readyz
[setup] 首账号引导码（只显示这一次）：********
[setup] 腾讯云控制台需放行入站 TCP:8787；外网验证 http://119.91.31.134:8787/health
```

> 引导码打印在终端，不写日志、不写 README、不进 git。若终端会录屏/共享，先处理再执行。

### 3.5 部署后 60 秒自检

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh status

# 期望：active (running)，/health 200，/readyz 200 且 db":"ok
sudo systemctl status maltese-relation --no-pager
curl -fsS http://127.0.0.1:8787/health
curl -fsS http://127.0.0.1:8787/readyz

# 期望：0.0.0.0:8787
ss -lntp | grep 8787

# 期望：日志是 JSON Lines，且不含 token / Authorization / 引导码
sudo journalctl -u maltese-relation -n 30 --no-pager
```

`/health` 应含 `"stage":"M3"`、`"contract":"1.0.0"`、`"auth":{"bootstrap_invite_code":true}`；
`/readyz` 应含 `"db":"ok"`、`"user_version":1`。

---

## 4. 首账号与删除引导码（必做）

### 4.1 注册首个账号

优先用客户端注册页，把安装时打印的 8 位码填进去。
没有客户端时可直接调 API（示例中的尖括号要替换成真实值）：

```bash
curl -sS -X POST http://119.91.31.134:8787/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"invite_code":"<8位引导码>","device_name":"老板的电脑"}'
```

成功后响应里会有 `account_id`、`device_token`、`refresh_token`。**token 只出现一次**，
不要贴到聊天/文档/截图里；客户端会自动保存。注册体只认
`invite_code / device_name / recovery_code_hash?` 三个字段；展示名由 `device_name` 截到 24 个码点，
多传字段会 400。

### 4.2 确认账号已落库

```bash
sudo -u maltese /usr/bin/node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync("/var/lib/maltese-relation/relation.sqlite");
  const row = db.prepare("SELECT COUNT(*) AS n FROM accounts").get();
  console.log("accounts =", row.n);
  db.close();
'
```

期望 `accounts = 1`（或你实际注册的数量）。

### 4.3 删除引导码并重启

```bash
sudo sed -i '/^BOOTSTRAP_INVITE_CODE=/d' /etc/maltese-relation.env
sudo chmod 600 /etc/maltese-relation.env
sudo systemctl restart maltese-relation

# 期望 200 且 bootstrap_invite_code=false
curl -fsS http://127.0.0.1:8787/health
```

说明：引导码只在库中账号数为 0 时生效，注册成功后本身已失效；删除它是为了防止
“误清库后重新生效”与日志/配置泄露。**这一条是上线验收项，不是可选优化。**

---

## 5. 日常运维

### 5.1 常用命令

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh status
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh restart
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh stop
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh start
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup

sudo systemctl status maltese-relation --no-pager
sudo journalctl -u maltese-relation -f
sudo journalctl -u maltese-relation --since "10 minutes ago" --no-pager
```

### 5.2 配置项（`/etc/maltese-relation.env`，600）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址；单机直连保持默认 |
| `PORT` | `8787` | 服务端口；改端口后同步改安全组 |
| `DB_PATH` | `/var/lib/maltese-relation/relation.sqlite` | SQLite 文件 |
| `MIGRATIONS_DIR` | `/opt/maltese-relation/migrations` | 迁移目录 |
| `ENVIRONMENT` | `production` | 只用于健康响应标识 |
| `BOOTSTRAP_INVITE_CODE` | 空 | 8 位数字；首账号后删除 |
| `ALLOWED_ORIGINS` | `*` | 保持 15 端点 parity；收紧时逗号分隔 |
| `TRUST_PROXY` | `0` | 直连公网必须 0；只有可信反代后才 1 |
| `MAX_BODY_BYTES` | `16384` | 16KB 契约硬上限，只能调小到 1024 |
| `LOG_LEVEL` | `info` | `debug/info/warn/error` |

改配置后必须 `restart`；改端口还要同步腾讯云安全组。

### 5.3 健康与就绪的区别

- `/health`：业务契约与配额信息，走 Worker 逻辑；返回 200 表示进程能处理请求。
- `/readyz`：`SELECT 1` + `BEGIN IMMEDIATE/ROLLBACK` 写锁探测；返回 503 表示数据库不可写。
- 监控建议：每 1 分钟 `curl -fsS http://127.0.0.1:8787/readyz`，失败才告警；不要暴露到公网。
- 429 会带 `Retry-After`；`Access-Control-Expose-Headers` 已包含 `retry-after, x-request-id`。

### 5.4 日志

- systemd journal + stdout JSON Lines；字段含 `request_id/ method/ path/ status/ duration_ms`。
- 日志**不记录** `Authorization`、token、邀请码明文、请求 body；路径会脱敏 UUID/长 hex/8 位码。
- 排障看 `journalctl -u maltese-relation -n 100 --no-pager`；不要为了排障把 `LOG_LEVEL=debug` 长期打开。

---

## 6. 备份、恢复演练与保留

### 6.1 自动备份

`install` 会安装 `/etc/cron.d/maltese-relation-backup`，每天 03:00 执行：

```bash
sudo cat /etc/cron.d/maltese-relation-backup
sudo tail -n 30 /var/log/maltese-relation-backup.log
sudo ls -lh /var/backups/maltese-relation/
```

`backup.sh` 行为：

- 优先 Node `node:sqlite` + `VACUUM INTO`；Node 不可用时才回退 `sqlite3 .backup`，两者都是热备份；
- 备份后做 `PRAGMA integrity_check` + 8 表计数，任一失败即非零退出，不覆盖旧备份；
- 文件 600，目录 700，默认保留 7 天（`RETENTION_DAYS=7`）；
- 轮转只删 `relation-*.sqlite`，不碰其它文件。

手动备份：

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup
```

### 6.2 恢复演练（建议每季度一次，先备份再演练）

```bash
# 1) 先做一份最新备份
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup
LATEST=$(sudo ls -1t /var/backups/maltese-relation/relation-*.sqlite | head -n 1)
echo "$LATEST"

# 2) 停服，保留现场
sudo systemctl stop maltese-relation
sudo cp -a /var/lib/maltese-relation/relation.sqlite \
  "/var/lib/maltese-relation/relation.sqlite.before-restore-$(date +%s)"
sudo rm -f /var/lib/maltese-relation/relation.sqlite-wal \
  /var/lib/maltese-relation/relation.sqlite-shm

# 3) 校验备份并放回
sudo -u maltese /usr/bin/node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  console.log(db.prepare("PRAGMA integrity_check").get());
  db.close();
' "$LATEST"

sudo cp "$LATEST" /var/lib/maltese-relation/relation.sqlite
sudo chown maltese:maltese /var/lib/maltese-relation/relation.sqlite
sudo chmod 600 /var/lib/maltese-relation/relation.sqlite

# 4) 启动并验收
sudo systemctl start maltese-relation
curl -fsS http://127.0.0.1:8787/readyz
```

验收：`/readyz` 200、客户端能登录并拉到原关系列表。若恢复后登录异常，先看时间是否同步、
再看 `journalctl`，不要反复覆盖数据库。

### 6.3 备份保留与异地

- 服务器本机 7 天轮转；建议每周把最新备份 `scp` 到另一台机器/对象存储（备份含账号与令牌哈希，按敏感数据处理）。
- 恢复目标：RPO ≤ 24 小时（依赖每日 03:00 备份）；高风险操作前先手动 `backup`。
- 不要直接 `cp` 正在写的 DB 文件；必须走 `backup.sh` 或 `VACUUM INTO`。

---

## 7. 回滚（目标 < 10 分钟）

### 7.1 代码回滚（最常见，约 1–2 分钟）

每次 `install` 会把上一版代码保存在 `/opt/maltese-relation.prev`。执行：

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh rollback
```

脚本会：停服 → 当前版本移到 `.failed` → `.prev` 换回 → 重装 unit/cron → 启动 → 等 `/readyz`。
若回滚版本也未就绪，会自动换回原版本并报错。数据目录全程不动。

限制：只保留**上一版**；再执行一次 install 会覆盖 `.prev`。当前 schema 为 `user_version=1`，
代码回滚兼容；未来若新增迁移，回滚前必须先恢复对应旧库（见 7.2）。

### 7.2 数据恢复（灾难恢复，目标 < 10 分钟）

```bash
sudo systemctl stop maltese-relation
sudo cp -a /var/lib/maltese-relation/relation.sqlite \
  "/var/lib/maltese-relation/relation.sqlite.before-dr-$(date +%s)"
sudo rm -f /var/lib/maltese-relation/relation.sqlite-wal \
  /var/lib/maltese-relation/relation.sqlite-shm
sudo cp /var/backups/maltese-relation/relation-<最新>.sqlite \
  /var/lib/maltese-relation/relation.sqlite
sudo chown maltese:maltese /var/lib/maltese-relation/relation.sqlite
sudo chmod 600 /var/lib/maltese-relation/relation.sqlite
sudo systemctl start maltese-relation
curl -fsS http://127.0.0.1:8787/readyz
```

RTO 实测目标 < 10 分钟（停服+拷贝+启动通常 1–2 分钟）；RPO 取决于最近一次备份。

### 7.3 紧急止损顺序

1. `systemctl stop maltese-relation`（先止血，客户端会连接失败而不是写坏数据）；
2. 保留现场：`cp` 当前 DB 与 journal 到 `/tmp` 或备份目录；
3. 按 7.1 回滚代码；仍不行按 7.2 恢复数据；
4. 恢复后只放行内测 IP，确认 `/readyz` 与登录后再放开。

---

## 8. 故障排查

| 现象 | 先查 | 处理 |
| --- | --- | --- |
| 外网 `curl` 连接被拒 | `ss -lntp \| grep 8787`；腾讯云安全组/防火墙 | 服务没监听看 journal；监听正常则补 TCP 8787 入站规则 |
| `systemctl status` 反复 restart | `journalctl -u maltese-relation -n 80 --no-pager` | 多为 env 校验失败（端口/路径/引导码格式）；修 `/etc/maltese-relation.env` 后 restart |
| `/readyz` 503 | `ls -l /var/lib/maltese-relation`；磁盘 `df -h` | 目录/文件属主必须是 `maltese:maltese`、600；磁盘满先清日志/旧备份 |
| 429 且带 `Retry-After` | 是否同一出口 IP 高频请求 | 桥接层单 IP 120 次/分；401/403 30 次/分；NAT 后多人共享 IP 会叠加，必要时调大内测出口或加白 |
| 413 `payload_too_large` | 请求体是否 >16KB | 契约硬上限；压缩/拆分请求，不要改 `MAX_BODY_BYTES` 超 16384 |
| `node:sqlite` / type-stripping 报错 | `node -v` | 必须 ≥22.18；`setup-ubuntu.sh install` 会校验，手动装的 Node 也要满足 |
| Node 在 nvm 的 `/root/.nvm` 下 | setup 报 "ProtectHome 会阻止" | systemd 以 `maltese` 用户运行且 `ProtectHome=true`，请把 Node 24 装到 `/usr/bin`/`/usr/local/bin`（NodeSource 即是） |
| `EADDRINUSE` | `ss -lntp \| grep 8787` | 旧进程/其它服务占用；停掉或改 `PORT` 并同步安全组 |
| 备份 cron 没跑 | `systemctl status cron`；`cat /etc/cron.d/...` | 确认 cron 服务在跑、文件 644、日志路径可写 |
| 回滚后起不来 | `/opt/maltese-relation.prev` 是否存在；journal | 用 7.2 恢复数据；仍失败保留现场再上报 |

排障红线：不要把 `BOOTSTRAP_INVITE_CODE`、`Authorization`、token、完整请求 body 贴到聊天/issue/日志里。

---

## 9. 安全与合规边界

- **明文 HTTP 仅内测**：≤20 人、已知成员、不对外宣传；token 在链路上可见。上公网前必须加 TLS 或可信反代。
- **非 root 运行**：systemd `User=maltese`、`ProtectSystem=strict`、`NoNewPrivileges=true`、`UMask=0077`。
- **配置 600**：`/etc/maltese-relation.env` 只 root 可读；不要提交到 git。
- **引导码**：首账号后删除；它只在 0 账号时生效，但仍按秘密处理。
- **不信任转发头**：直连时 `TRUST_PROXY=0`，桥接层只信 `socket.remoteAddress`，忽略伪造的
  `X-Forwarded-For` / `cf-connecting-ip`；只有挂可信反代才设 1。
- **限流**：单 IP 120 次/分；401/403 30 次/分；全局注册失败 100 次/小时熔断；Map 有上限并定期清理。
- **响应头**：`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex`。
- **数据最小化**：8 张表，无群聊、无聊天正文；备份含账号与令牌哈希，按敏感数据保管。
- **不写死密钥**：源码/仓库/文档不出现真实引导码、token、数据库口令；只通过 env 注入。
- **变更纪律**：不改版本号、不 merge main、不 push/tag/Release，除非老板明确说“发布”。

---

## 10. 验收清单（S2–S5 / S9）

| 项 | 命令 | 期望 |
| --- | --- | --- |
| S2 单命令启动 | `sudo bash deploy/setup-ubuntu.sh install` | 退出码 0，service active，`/health` + `/readyz` 200 |
| S2 重启保留 | `sudo systemctl restart maltese-relation` 后登录 | 账号/关系仍在，`user_version=1` |
| S3 15 端点 parity | `E:\node.js\node.exe scripts/run-tests.mjs`（开发机） | 全绿，含 `server-http-parity` |
| S4 16KB | 发送 >16KB body | 413 `payload_too_large`，连接关闭 |
| S4 伪造 XFF | 带 `X-Forwarded-For` 连发注册 | 第 6 次 429，带 `Retry-After`，不被 XFF 绕过 |
| S4 日志脱敏 | `journalctl -u maltese-relation` | 无 token/Authorization/引导码明文 |
| S5 部署包 | `bash deploy/make-bundle.sh` | 生成 `dist/maltese-relation-*.tar.gz`，不含 node_modules |
| S5 备份 | `setup-ubuntu.sh backup` | 新文件 600，`integrity_check=ok`，8 表 |
| S9 回滚 | `setup-ubuntu.sh rollback` | `/readyz` 200，数据未丢 |
| 运维 | `setup-ubuntu.sh status` | 输出 service、health、readyz、端口、最近日志 |

---

## 11. 文件地图（部署后）

```
/opt/maltese-relation/
├── server/            # Node 适配层：main/config/http-bridge/sqlite-d1/ip-gate/security/logger
├── src/               # 15 端点业务代码（与 Cloudflare Worker 共用）
├── migrations/        # 0001_init.sql（8 表 + 10 索引）
├── deploy/            # systemd/env 模板/backup.sh/setup-ubuntu.sh
├── package.json
└── README.md

/etc/maltese-relation.env                 # 600，root
/etc/systemd/system/maltese-relation.service
/etc/cron.d/maltese-relation-backup
/var/lib/maltese-relation/relation.sqlite # 600，maltese
/var/backups/maltese-relation/            # 700，root
/var/log/maltese-relation-backup.log      # 600，root
```

开发机上的关系包源码：`relation-worker/`；预研与契约：`docs/research-t31-tencent-server.md`。
