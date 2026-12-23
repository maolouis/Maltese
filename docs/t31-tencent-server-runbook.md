# T-31 / T-70 腾讯云 Linux 服务端运维手册（relation-worker · schema v5）

> 适用对象：`relation-worker`（关系插件 + 账号 v2 + 待办双向同步 + 路线 A 纯内存聊天中继）腾讯云单机部署。
> 目标机器：`119.91.31.134`（Ubuntu 22.04/24.04；内测暂定 ≤20 个预置账号）。
> 当前内测口径：客户端内测白名单地址 `http://119.91.31.134:8787`（**仅短期封闭内测、必须限制腾讯云安全组源 IP 白名单**）；正式口径为 HTTPS 反代。
> 本版对应 `user_version=5`、共 **26 张 SQLite 表**，启用 `ACCOUNT_V2_ENABLED=1`、`ACCOUNT_V2_REGISTER_ENABLED=0`（公网注册默认关闭）、`SYNC_ENABLED=1`、`CHAT_RELAY_ENABLED=1`。

> 一句话：在服务器 `relation-worker` 目录执行 `sudo bash deploy/setup-ubuntu.sh install`。
> 它会在**停止线上服务之前**先检查 Node、用 staged `server/config.ts` 对 `/etc/maltese-relation.env` 做配置预检（`ConfigError` 直接安全退出，现有服务和数据库不受影响），通过后再替换代码、启动 systemd、等待 `/readyz` 并自动执行只读 `doctor`。

---

## 1. 拓扑、端口与安全硬边界

### 1.1 推荐拓扑（进程只监听回环）

```
客户端（Windows 桌面 / Android）
   │  公网 HTTPS :443（正式） 或 HTTP :8787（短期封闭内测 + 安全组白名单）
   ▼
腾讯云 Ubuntu（Nginx / Caddy 监听公网地址）
   │  proxy_pass http://127.0.0.1:8787（或内测端口方案下的 127.0.0.1:18787）
   │  覆盖 X-Forwarded-For = 客户端真实 IP
   ▼
systemd: maltese-relation（User=maltese, ProtectHome/ProtectSystem 加固）
   node server/main.ts
     ├─ 监听 HOST=127.0.0.1（强制回环！）
     └─ SQLite /var/lib/maltese-relation/relation.sqlite（WAL，26 张表，PRAGMA user_version=5）
```

- **强制回环规则（代码硬校验，见 `server/config.ts`）**：
  - 未配置 `TLS_CERT_PATH` 与 `TLS_KEY_PATH` 时，`HOST` 非回环（`127.0.0.1`/`::1`/`localhost`）→ 启动抛 `ConfigError("HOST", "plaintext HTTP requires a loopback-only listener")`；
  - `TRUST_PROXY=1`（或 `true`）时，`HOST` 也必须回环 → 否则抛 `ConfigError("TRUST_PROXY", ...)`；
  - 代码里 `HOST` 默认就是 **`127.0.0.1`**（旧文档写 `0.0.0.0` 已过时）。**不要试图把 `HOST` 改回 `0.0.0.0` 来开放公网**，改后服务根本起不来。
- **XFF 采信规则（`server/http-bridge.ts`）**：只有 `TRUST_PROXY=1` **且**直连 TCP socket 来源是回环地址时才采信 `X-Forwarded-For`，且**取逗号分隔的第一段**。非回环直连 socket 永远忽略 XFF 头。
  因此 Nginx 必须 `proxy_set_header X-Forwarded-For $remote_addr;`（**覆盖**外部请求自带的伪造 XFF），**严禁使用 `$proxy_add_x_forwarded_for`**（它会把外部伪造值排在第一段，导致按 IP 限流失效/误伤）。
- **数据表与迁移链（幂等，启动自动执行）**：
  - `0001_init.sql` → v1：8 张表（`accounts`、`devices`、`relations`、`relation_invites`、`presence_snapshots`、`rtc_sessions`、`rtc_signals`、`reminder_configs`）；
  - `0002_pairing.sql`、`0003_soccer.sql`、`0004_soccer_invitations.sql` → v2–v4：账号凭据 `account_credentials`、配对 `active_partners` 等、踢球 `soccer_matches`/`soccer_rounds`/`soccer_actions`/`soccer_invitations`/`soccer_invitation_actions` 及限流 `rate_limits` 等，累计 **23 张表**，`user_version=4`；
  - `0005_sync.sql` → v5：新增 **`sync_items`（15 列，`summary` 存待办标题）、`sync_ops`（4 列，7 天幂等）、`sync_state`（7 列，`sync_seq`/`tombstone_floor_seq`/manifest）** 3 张同步表，总计 **26 张表**，`user_version=5`。
- **敏感数据边界**：26 张表中没有群聊表、没有聊天正文持久表；路线 A `/v1/chat-relay/*` 聊天正文和回复只在**进程内存**保留 ≤60s（回复产生后立即清空用户原文），除限流哈希计数桶写 `rate_limits` 外不执行任何业务 SQL。`sync_items.summary` 只存用户主动开启待办同步后的待办标题（且墓碑强制清空为 `""`）。不要手工加表或改列。
- **旧配对路由冻结**：`/v1/auth/register` 仅在库中 0 账号且带正确 `BOOTSTRAP_INVITE_CODE` 时可用于首个引导账号，其余情况 426 `upgrade_required`；`/v1/relations/invite`、`/v1/relations/accept` 已关闭（426 `upgrade_required`），配对请用配对码路由 `/v1/pairing/*`。

### 1.2 内测公网 8787 反代：Nginx 与 Node 的端口绑定冲突（必看）

Linux 上 Node 监听 `127.0.0.1:8787` 时，Nginx 再 `listen 0.0.0.0:8787;`（或 `listen 8787;`）会因覆盖同一本地地址而报 **`EADDRINUSE`**。同时腾讯云 CVM 公网 IP `119.91.31.134` 是 **1:1 NAT**，服务器网卡上通常只有**内网 IP**，直接写 `listen 119.91.31.134:8787;` 会报 `cannot assign requested address`。有两种已验证可行的拓扑（任选其一）：

| 方案 | Node `HOST` / `PORT` | Nginx `listen` | Nginx `proxy_pass` | 客户端地址 | 说明 |
| --- | --- | --- | --- | --- | --- |
| **方案 1：Nginx 绑内网 IP:8787（Node 端口不用改）** | `127.0.0.1` / `8787` | `<eth0内网IP>:8787`（如 `10.0.x.x:8787`） | `http://127.0.0.1:8787` | `http://119.91.31.134:8787` | 先 `ip -4 addr` 查内网 IP；Nginx 只绑内网 IP 的 8787，不与 `127.0.0.1:8787` 冲突，NAT 自动把公网 8787 映射到内网 IP |
| **方案 2：Nginx 占 `0.0.0.0:8787`，Node 改回环 `18787`（推荐，更直白）** | `127.0.0.1` / **`18787`** | `8787`（即 `0.0.0.0:8787`） | `http://127.0.0.1:18787` | `http://119.91.31.134:8787` | 把 `/etc/maltese-relation.env` 的 `PORT=18787` 改好后 `install`/`restart`；`doctor` 会自动按 `PORT` 探 `http://127.0.0.1:18787/readyz` |

- 正式 HTTPS 部署（推荐）：Nginx `listen 443 ssl;`（公网 443 由证书保护）反代 `https://你的域名` 到 `http://127.0.0.1:8787`，此时 Node `PORT` 保持 `8787`、Nginx 不必监听公网 8787（腾讯云安全组公网 8787 入站应删除/关闭），桌面代理配置 `https://<域名>`。

---

## 2. 腾讯云控制台入站规则（必须限源 IP，禁止明文全网开放）

1. 登录腾讯云控制台进入目标实例（CVM：实例详情 → **安全组** → 入站规则；Lighthouse：实例详情 → **防火墙**）。
2. **正式 HTTPS 方案**：只放行 TCP **443**（来源 `0.0.0.0/0` 或业务需要的来源）；**不要**对公网放行 8787 明文端口。
3. **短期封闭内测 HTTP `119.91.31.134:8787` 方案**：协议 TCP、端口 **8787**、来源**逐条填内测成员公网 IP（如 `x.x.x.x/32`）**，策略允许；**禁止 `0.0.0.0/0` 长期开放明文 8787**。成员换 IP 时及时更新白名单。
4. 服务器本机若启用 `ufw`：不要直接 `ufw enable`（先放行 SSH 22）。当 `HOST=127.0.0.1` 回环监听时，`setup-ubuntu.sh` **不会**主动 `ufw allow 8787/tcp`（后端不需要防火墙层面对公网直通，入站由反代端口与安全组白名单管）。

验证（服务器与本机）：

```bash
# 服务器上：应看到 127.0.0.1:18787（方案 2）或 127.0.0.1:8787（Node），以及 Nginx 的监听
ss -lntp | grep -E '8787|18787'

# 服务器本机：完整探针（含 user_version:5）
curl -fsS http://127.0.0.1:8787/readyz   # 方案 2 改为 127.0.0.1:18787

# 白名单内的内测电脑（不是服务器）：
curl -i --max-time 5 http://119.91.31.134:8787/health
curl -i --max-time 5 http://119.91.31.134:8787/readyz   # 非回环 socket 来源只返回 {ok, db}，不暴露 user_version
```

---

## 3. 首次部署与升级（单命令）

### 3.1 前置

- Ubuntu 22.04/24.04（目标机实测 24.04 LTS），root 或 sudo；
- Node **≥ 22.18**（`node:sqlite` + `process.features.typescript === "strip"`），推荐 **Node 24 LTS**；Node 需在 `/usr/bin` 或 `/usr/local/bin`（`/root/.nvm` 下会被 systemd `ProtectHome=true` 拦截）。缺 Node 时脚本默认用 NodeSource 安装 Node 24（`AUTO_INSTALL_NODE=0` 可禁用自动安装）；
- 不需要 `sqlite3` CLI（备份用 Node `node:sqlite` 的 `VACUUM INTO`），零运行时 npm 依赖。

### 3.2 打包上传与安装

本地打包（在 `relation-worker` 目录，会自动包含整个 `server/` 目录，含 `server/tools/provision-account.mjs`）：

```bash
bash deploy/make-bundle.sh
# 产物：dist/maltese-relation-<UTC 时间>.tar.gz（不含 node_modules/tests/本地数据）
scp dist/maltese-relation-*.tar.gz root@119.91.31.134:/tmp/
```

服务器：

```bash
sudo rm -rf /tmp/maltese-relation && sudo mkdir -p /tmp/maltese-relation
sudo tar xzf /tmp/maltese-relation-*.tar.gz -C /tmp/maltese-relation
cd /tmp/maltese-relation
# 若采用内测方案 2（Nginx 占公网 8787）：先创建或预编辑 env，或在首次安装后改 PORT=18787 并配好 Nginx 再 restart
sudo bash deploy/setup-ubuntu.sh install
```

**首次安装但采用内测方案 2 的推荐顺序**（避免默认 `PORT=8787` 被旧配置或后续 Nginx 占用冲突）：

1. 先复制模板到目标位置或直接首跑 install 后立即改端口；更稳妥的做法是**首次安装前先写好 env**：
   `sudo install -m 600 -o root -g root deploy/maltese-relation.env.example /etc/maltese-relation.env`，再把其中 `PORT=8787` 改为 `PORT=18787`；
2. 再执行 `sudo bash deploy/setup-ubuntu.sh install`（脚本检测到 `$ENV_FILE` 已存在会保留它，只打印一次提示）。

### 3.3 install 的安全执行顺序（T-70 加固）

1. 校验 Node 版本 / `node:sqlite` / type-stripping，建 `maltese` 系统用户与目录（代码 `/opt/maltese-relation` 750、数据 `/var/lib/maltese-relation` 700、env `/etc/maltese-relation.env` 600、备份 `/var/backups/maltese-relation` 700）。
2. 把 `server/ src/ migrations/ deploy/ package.json README.md` 复制到暂存目录 `/opt/maltese-relation.new`（含 `server/tools/provision-account.mjs`）。
3. 准备 `/etc/maltese-relation.env`：
   - **不存在（首次安装）**：从模板复制（模板已含 `HOST=127.0.0.1`、`ACCOUNT_V2_ENABLED=1`、`ACCOUNT_V2_REGISTER_ENABLED=0`、`SYNC_ENABLED=1`、`CHAT_RELAY_ENABLED=1`），额外写入随机生成的 8 位 `BOOTSTRAP_INVITE_CODE`（**仅终端打印一次**）。内测不用 `/v1/auth/register` 引导码建号时可删掉它或留空（预置账号见 §4）。
   - **已存在（从旧版升级保留 env）**：保留原文件内容，但会主动检查并打印 `WARN`：
     - 未开 `ACCOUNT_V2_ENABLED=1` → 警告 `/v2/auth/*` 会返回 503 `accounts_disabled`，须手动补 `ACCOUNT_V2_ENABLED=1`；
     - `ACCOUNT_V2_REGISTER_ENABLED=1` → 警告公网注册已开放，建议改回 `0`；
     - `HOST` 非回环 → 警告将触发 `ConfigError`（内测必须改成 `HOST=127.0.0.1` + 反代）。
4. **停机前预检**：用 staged 代码的 `server/config.ts` `loadConfig` 读取并校验 `$ENV_FILE`；若抛 `ConfigError`，脚本只删除 `.new` 暂存目录并以非零退出，**当前线上服务不停、代码不换、数据库不动**。
5. 预检通过后：停止运行中的旧服务 → 把旧代码移到 `/opt/maltese-relation.prev`（覆盖旧 `.prev`）→ `.new` 就位 → 安装 systemd 单元与备份 cron → `systemctl restart` → 30s 内等 `/health` 与 `/readyz` 200。
6. 自动运行只读 `doctor`（§5.2）；不通过则非零退出并打印 Level 0/1/2 处置指引（绝不自动删库）。

### 3.4 从 T-31（v1 / v4）升级到 T-70（v5）上线前必做

生产升级属于生产变更，须老板/owner 在维护窗口签批后执行：

1. **先手动备份当前库**（或立即 `sudo bash deploy/setup-ubuntu.sh backup`）；若是从极老库升级，确认已有冷备快照（`systemctl stop` 后 `cp -a /var/lib/maltese-relation` 整目录冷备到独立目录是最稳的升级前快照，冷备完再 `systemctl start` 原服务继续跑，然后再执行升级 install）。
2. 检查 `/etc/maltese-relation.env`：
   - `HOST=127.0.0.1`；
   - `ACCOUNT_V2_ENABLED=1`；
   - `ACCOUNT_V2_REGISTER_ENABLED=0`；
   - `MAX_ACCOUNTS=20`；
   - `SYNC_ENABLED=1`、`CHAT_RELAY_ENABLED=1`（若暂不开放路线 A 可先设 `CHAT_RELAY_ENABLED=0`）；
   - 反代拓扑确定 `PORT`（HTTPS 反代 443→8787 用 `PORT=8787`；内测 Nginx 占 `0.0.0.0:8787` 用 `PORT=18787`）；
   - 在反代后面设 `TRUST_PROXY=1`（直连无反代才 `0`）。
3. 配好 Nginx/Caddy 反代（§3.5）与腾讯云安全组白名单。
4. 执行 `sudo bash deploy/setup-ubuntu.sh install`；服务启动时自动跑 `0002`–`0005` 幂等迁移把 `user_version` 升到 5（26 表），随后自动 `doctor` 验证 `user_version=5`、26 表、关键列 `tombstone_floor_seq`、`integrity_check=ok`、`foreign_key_check` 0 违规、`/readyz` 200。
5. 验收迁移后数据：原有 `accounts` 行数不减、关系列表能查到、旧账号能登录（或用 §4 预置新账号）。

### 3.5 Nginx 与 Caddy 反代示例

**Nginx（标准 HTTPS 443 → 回环 8787）**：

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name relation.example.com;

    ssl_certificate     /etc/letsencrypt/live/relation.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relation.example.com/privkey.pem;

    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # 必须覆盖而非追加！否则外部伪造 XFF 会占据第一段绕过按 IP 限流
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout 35s;
    }
}
```

**Nginx（内测临时公网 8787 → 回环 18787，配合 env `PORT=18787`）**：

```nginx
server {
    listen 8787 default_server;
    listen [::]:8787 default_server;
    server_name _;
    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:18787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

> 若用「方案 1：Nginx 只绑 `<eth0内网IP>:8787`」，把 `listen` 改为 `listen <eth0内网IP>:8787;`，`proxy_pass` 改为 `http://127.0.0.1:8787`，env 保持 `PORT=8787`。

**Caddy（自动 HTTPS 示例）**：

```caddyfile
relation.example.com {
    reverse_proxy 127.0.0.1:8787 {
        # Caddy 默认会设置 X-Forwarded-For；为确保覆盖外部伪造头，可显式指定仅追加可信来源或在前面清洗：
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}
    }
}
```

改反代后：`sudo nginx -t && sudo systemctl reload nginx`（或 `sudo systemctl reload caddy`），再执行 `sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor` 验证。

---

## 4. 账号管理（内测推荐离线预置 + 登录）

### 4.1 公网密码注册默认关闭

- `ACCOUNT_V2_REGISTER_ENABLED` 默认 `0`：任何人对 `POST /v2/auth/register` 的请求都会得到 **`403 {"error":{"code":"registration_disabled", ...}}`**。
- 即使误开为 `1`，受 `MAX_ACCOUNTS`（默认 20）原子槽位限制，超上限返回 `409 registration_unavailable`；`doctor` 检测到 `ACCOUNT_V2_REGISTER_ENABLED=1` 会打印醒目安全警告（但不阻断服务运行）。
- **内测严禁开放公网注册给陌生人**，推荐保持 `ACCOUNT_V2_REGISTER_ENABLED=0`，统一用下面的离线脚本建号。

### 4.2 离线预置账号（`server/tools/provision-account.mjs`）

工具纯 Node ESM（只用内置 `node:sqlite`、`node:crypto`），可直接在服务器 `node` 执行，密码哈希参数与 `src/account-v2.ts` 完全一致（PBKDF2-SHA256，210,000 次迭代，16 字节盐，32 字节 hex）：

```bash
sudo node /opt/maltese-relation/server/tools/provision-account.mjs \
  --name "老板" \
  --db /var/lib/maltese-relation/relation.sqlite \
  --max-accounts 20
```

- `--name`：1..24 个字符、无控制字符（与 DB `display_name` CHECK 一致）。
- `--db`：默认取环境变量 `DB_PATH` 或 `/var/lib/maltese-relation/relation.sqlite`。
- `--max-accounts`：默认取 `MAX_ACCOUNTS` 环境变量（未设时默认 20，`0` = 不限）。在 `BEGIN IMMEDIATE` 事务内原子检查 `COUNT(*) < max` 后插入，可与运行中服务端 WAL 并发执行。
- **行为保证**：写 `accounts`（`status='active'`）与 `account_credentials` 两行，**不预插 `devices`**；`created_at`/`updated_at` 使用**秒**。
- **输出**：只在终端打印一次 `account_id`（UUID）、24 位一次性密码（base64url）和 64 位 hex 恢复码。库中只存 PBKDF2 哈希、盐与 SHA-256 哈希。超限拒绝时以退出码 3 退出且不打印任何密码。
- **安全提醒**：执行前确认终端未在录屏/共享，立即把三样东西抄进离线密码管理器（恢复码让用户本人保存，忘记密码找回用；找回成功会轮换新恢复码）。

### 4.3 客户端登录、刷新与找回

- 登录：`POST /v2/auth/login`，body `{ "account_id": "<uuid>", "device_name": "1..32字", "password": "<密码>" }`（限流：每 IP 10 次/10 分钟、每账号 ID 10 次/10 分钟、全局 1000 次/10 分钟）。
- 200 返回 `{ account_id, device_id, device_token, refresh_token }`，服务端自行建 `devices` 行。
- 刷新：`POST /v1/auth/refresh` body `{ "refresh_token": "..." }` → 200 `{ "device_token": "<新token>" }`。**`device_token` 会被轮换，旧 token 立即失效**（`refresh_token` 不变；限流 `refresh:ip` 30/600s）。客户端务必原子替换本地存储的 `device_token`。
- 找回：`POST /v2/auth/recover` body `{ account_id, device_name, password(新密码), recovery_code(64hex) }` → 改密码、换发新恢复码、**吊销该账号全部旧设备**并签发新设备 token（旧设备收到 401 会回到登录态，属预期行为）。桌面端同步与桌面关系插件登录是独立 `device_id`，互不影响。
- 登出：`DELETE /v1/devices/:id` 只撤销指定设备，不吊销整个账号其它设备。

### 4.4 旧引导码流程（兼容保留，非内测主用）

首次安装若 `BOOTSTRAP_INVITE_CODE` 非空且库中 0 账号，可用 `POST /v1/auth/register`（`invite_code` + `device_name`）创建首个引导账号（无密码账号，随后可用 `/v2/auth/attach` 设置密码）。
**首账号创建后必须清除引导码**（即使预置脚本建了账号也会使引导码因 `accounts > 0` 而失效，但仍建议删除）：

```bash
sudo sed -i '/^BOOTSTRAP_INVITE_CODE=/d' /etc/maltese-relation.env
sudo systemctl restart maltese-relation
curl -fsS http://127.0.0.1:8787/health   # 确认 bootstrap_invite_code 为 false
```

---

## 5. 日常运维与 `doctor` 只读巡检

### 5.1 常用命令

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh status
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh restart
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh stop
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh start
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup

sudo systemctl status maltese-relation --no-pager
sudo journalctl -u maltese-relation -n 100 --no-pager
sudo journalctl -u maltese-relation -f
```

### 5.2 `doctor` 检查内容（全程只读，不改库/不改代码/不停服）

命令：`sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor`

1. **SQLite 只读检查**（以 `readOnly: true` 打开 `${DATA_DIR}/relation.sqlite`，支持 `DOCTOR_NODE_BIN=/path/to/node` 指定 Node）：
   - `PRAGMA user_version` **必须等于 5**；
   - 表数（不含 `sqlite_*`）**必须 ≥ 26**；必须存在 `accounts`、`devices`、`account_credentials`、`sync_items`、`sync_ops`、`sync_state`；
   - `sync_state` 必须含 `tombstone_floor_seq` 列（`PRAGMA table_info` 检查）；
   - `PRAGMA integrity_check` 必须恰好返回一行 `ok`；`PRAGMA foreign_key_check` 必须 0 违规；
   - 打印汇总（表数、账号**计数** `accounts=N`、完整性、外键违规数、缺失表数），不打印任何账号 ID/标题/哈希。
2. **env 检查**（读取 `ENV_FILE`，默认 `/etc/maltese-relation.env`）：
   - `HOST` 非回环且 `TRUST_PROXY` 为 `1/true` → 报 `ConfigError TRUST_PROXY` 错误，退出码 1；
   - `HOST` 非回环且未配 `TLS_CERT_PATH`/`TLS_KEY_PATH` → 报 `ConfigError HOST`（`plaintext HTTP requires a loopback-only listener`），打印修复指引（保持 `HOST=127.0.0.1` + Nginx/Caddy 反代 + XFF `$remote_addr` 覆盖 + 安全组白名单 + 8787 端口冲突解法），退出码 1；
   - `ACCOUNT_V2_REGISTER_ENABLED=1` → 打印「公网密码注册开放」醒目警告（warn，不单独导致失败）；
   - `ACCOUNT_V2_ENABLED` 非 `1` → 警告 `/v2/auth/*` 会 503 `accounts_disabled`（warn）。
3. **HTTP 就绪检查**：`curl http://127.0.0.1:${PORT}/readyz`（`PORT` 从 `ENV_FILE` 读取，默认 8787），必须返回 HTTP **200**。离线/隔离演练可用 `DOCTOR_SKIP_HTTP=1` 跳过 HTTP 项（生产验收**不要**跳过）。

环境覆盖（便于在隔离目录演练而不碰 `/etc`/`/var`）：`DATA_DIR=... ENV_FILE=... APP_DIR=... DOCTOR_NODE_BIN=... DOCTOR_SKIP_HTTP=1 bash deploy/setup-ubuntu.sh doctor`。`doctor` 不强制要求 root（只要能读 DB 文件与 env 文件即可运行）。

### 5.3 配置项全表（`/etc/maltese-relation.env`，600）

| 变量 | 模板值 / 代码默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | **必须保持回环**（未配 TLS 或 `TRUST_PROXY=1` 时代码硬拒非回环） |
| `PORT` | `8787` | 本机回环监听端口；Nginx 绑公网 `0.0.0.0:8787` 时改 **`18787`** 避免冲突 |
| `DB_PATH` | `/var/lib/maltese-relation/relation.sqlite` | SQLite 文件路径 |
| `MIGRATIONS_DIR` | `/opt/maltese-relation/migrations` | 迁移 SQL 目录（含 `0001`–`0005`） |
| `ENVIRONMENT` | `production` | 健康响应标识 |
| `BOOTSTRAP_INVITE_CODE` | 模板空；install 首次生成 | 8 位数字；0 账号引导用，建号后清空/删除 |
| `ALLOWED_ORIGINS` | `*` | 逗号分隔收紧时慎用，保持 CORS 可用 |
| `TRUST_PROXY` | 模板 `1`（代码默认 0） | 挂 Nginx/Caddy 反代设 `1`；直连无反代调试设 `0`；非回环 HOST + `1` 会抛 `ConfigError` |
| `ACCOUNT_V2_ENABLED` | 模板 `1` | 账号 v2 开关；非 `1` 时 `/v2/auth/*` 返回 503 `accounts_disabled` |
| `ACCOUNT_V2_REGISTER_ENABLED` | `0` | 公网密码注册开关；非 `"1"` 一律 403 `registration_disabled` |
| `MAX_ACCOUNTS` | 模板 `20`（代码默认 0=不限） | 账号上限（仅限制注册接口；预置脚本也用 `--max-accounts` 把关） |
| `SYNC_ENABLED` | 模板 `1` | 待办同步总开关；`"0"` → 503 `sync_disabled`（`Retry-After: 1800`） |
| `CHAT_RELAY_ENABLED` | 模板 `1` | 路线 A 聊天中继开关；`"0"` → 503 `chat_relay_disabled`（`Retry-After: 300`） |
| `MAX_BODY_BYTES` | `16384` | 契约 16KB 硬上限，只能调小（最小 1024）不能调大 |
| `LOG_LEVEL` | `info` | `debug/info/warn/error`；不要长期开 debug |

改配置后执行 `sudo systemctl restart maltese-relation`（若改 `PORT`，Nginx `proxy_pass` 与 `doctor` 需同步一致）。

### 5.4 健康检查与日志脱敏

- `/health`：200 返回 `stage`、`contract`、端点清单与 `auth.bootstrap_invite_code`（布尔）等。
- `/readyz`：真实 `SELECT 1` + 写锁探测（带 3s 成功缓存 TTL）：
  - 从 **127.0.0.1 / ::1 本机回环 socket** 访问返回完整 JSON，含 `"db":"ok"`、`"user_version":5`；
  - 从**非回环 socket**（如经 Nginx 从外网或内网 IP 访问）只返回 `{ "ok": ..., "db": "ok" }`，不暴露 `user_version`、`environment`、`uptime_seconds`，且纳入 `IpGate` 限流。因此 `doctor` 走 `127.0.0.1` 本机回环才能确认 `user_version`。
- 启动日志：`server/main.ts` 输出固定 19 字段 JSON 启动记录，避免 `sanitizeLogFields` 截断。
- 请求/异常日志：只含 `request_id`、`method`、脱敏 `path`、`status`、`duration_ms`、`error_name` 等固定字段；**绝不打印 `Authorization`、`device_token`、`refresh_token`、密码、引导码、待办 `title/summary` 或聊天正文/回复正文**（400 校验 `issues` 也只含字段名与静态英文 detail）。`429/503` 响应的 `Access-Control-Expose-Headers` 含 `retry-after, x-request-id`。

---

## 6. 备份、恢复演练与 WAL 纪律

### 6.1 `backup.sh` 行为与默认校验口径（T-70 更新）

cron 配置在 `/etc/cron.d/maltese-relation-backup`（默认每天 03:00），备份目录 `/var/backups/maltese-relation`（700），备份文件 `chmod 600`，默认保留 7 天（`RETENTION_DAYS=7`，轮转只删该目录下 `relation-*.sqlite`）。

`deploy/backup.sh` 现在默认严格按 **T-70 v5** 校验（可用环境变量显式覆盖以兼容运维临时备份旧库）：

- `EXPECTED_MIN_TABLES`：默认 **26**（`TABLES >= EXPECTED_MIN_TABLES`，非整数拒绝）；
- `MIN_USER_VERSION`：默认 **5**（`user_version >= MIN_USER_VERSION`）；
- **关键表存在性**：必查 `accounts`、`devices`；当 `EXPECTED_MIN_TABLES >= 26` 时另查 `account_credentials`、`sync_items`、`sync_ops`、`sync_state`；
- **`PRAGMA integrity_check`**：必须全部返回 `ok`；**`PRAGMA foreign_key_check`**：必须 0 违规；
- **源库只读备份**：用 `new DatabaseSync(source, { readOnly: true })` 打开源库执行 `VACUUM INTO`（`node:sqlite` 的只读连接支持 `VACUUM INTO`），或回退 `sqlite3 .backup`；**绝不以写模式打开线上库做备份**；
- 检查目标库也用 `{ readOnly: true }`；成功后才 `mv` 为正式文件名并 `chmod 600`，日志输出真实数值 `"tables":26,"user_version":5`；
- **临时边车清理**：失败 trap `cleanup` 与成功清理都只删除本次临时文件 `$TMP` 及 `$TMP-wal`、`$TMP-shm`、`$TMP-journal` —— **绝不触碰线上 `$DB_PATH` 的 `-wal`/`-shm`**；失败时不覆盖、不删除已有正式备份，退出码为 2。

手动备份：

```bash
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup
# 直接调用脚本自定义备份目录：
sudo DB_PATH=/var/lib/maltese-relation/relation.sqlite BACKUP_DIR=/var/backups/maltese-relation \
  bash /opt/maltese-relation/deploy/backup.sh
# 若确需备份一份升级前 v4 库（23 表、user_version=4）：
sudo DB_PATH=/path/to/v4.sqlite BACKUP_DIR=/tmp/bk EXPECTED_MIN_TABLES=23 MIN_USER_VERSION=4 \
  bash /opt/maltese-relation/deploy/backup.sh
```

> 注意（跨平台挂载）：在 WSL 的 `/mnt/f/...`（Windows NTFS DrvFs，未开启 `metadata` 挂载选项）上演练时，`ls -l` 可能显示 `0777`，那是 DrvFs 不保存 POSIX 权限位的已知现象；在生产 Ubuntu 原生 ext4（`/var/backups/...`）上 `chmod 600` 与目录 `700` 正常生效。

### 6.2 备份铁律：禁止在运行中只 `cp` 主库文件

SQLite 使用 WAL 模式，新写入的数据（包括迁移写入的 `user_version=5` 和 `sync_*` 表数据页）可能**还在 `relation.sqlite-wal` 里，尚未 checkpoint 进 `relation.sqlite` 主文件**。服务运行中直接 `cp relation.sqlite` 单文件会拿到**旧快照（例如仍是 user_version=1 且缺新表）**——这一点已在隔离演练中实测复现并验证。

正确做法二选一：
1. **热备份一律用 `backup.sh` / `VACUUM INTO` / `.backup`**（由 SQLite 读取主文件+WAL 合并输出完整新库，自包含无 `-wal`）；
2. **整目录冷备必须先 `systemctl stop maltese-relation`**：systemd 正常停止时 `SIGTERM` 会触发服务端关闭流程（停止接收新请求 → checkpoint WAL → 关闭 DB），确认进程退出后（`systemctl is-active` 为 `inactive`）再 `cp -a /var/lib/maltese-relation <目标目录>`。停服未成功前绝不删 `-wal`/`-shm`、绝不强杀后直接拷主文件。

### 6.3 恢复演练（建议每季度一次）

```bash
# 1) 生成并校验一份最新备份（备份脚本已自动检查 26 表、uv>=5、integrity、fk）
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup
LATEST=$(sudo ls -1t /var/backups/maltese-relation/relation-*.sqlite | head -n 1)
echo "$LATEST"

# 2) 停服（确认已停止，WAL 已干净关闭）并保留当前现场
sudo systemctl stop maltese-relation
sudo systemctl is-active maltese-relation   # 期望 inactive
sudo cp -a /var/lib/maltese-relation "/var/lib/maltese-relation.before-restore-$(date +%s)"
# 确认停服后主库已含全部数据后，若仍有残留边车再清理（仅限已确认进程停止！）：
sudo rm -f /var/lib/maltese-relation/relation.sqlite-wal /var/lib/maltese-relation/relation.sqlite-shm

# 3) 只读校验备份文件 user_version / integrity，再覆盖
sudo -u maltese /usr/bin/node --disable-warning=ExperimentalWarning -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  console.log("user_version =", db.prepare("PRAGMA user_version").get().user_version);
  console.log("integrity =", JSON.stringify(db.prepare("PRAGMA integrity_check").all()));
  db.close();
' "$LATEST"

sudo cp "$LATEST" /var/lib/maltese-relation/relation.sqlite
sudo chown maltese:maltese /var/lib/maltese-relation/relation.sqlite
sudo chmod 600 /var/lib/maltese-relation/relation.sqlite

# 4) 启动并验收
sudo systemctl start maltese-relation
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor
```

- 异地留存：服务器本地保留 7 天；建议每周用 `scp` 把最新备份拉到另一台受控机器（备份含密码哈希、令牌 SHA-256 哈希与待办标题，按敏感数据保管，不要传公开网盘/群聊）。
- 恢复目标：RPO ≤ 24 小时（依赖每日 03:00 备份；若待办/账号变更频繁可缩短 cron 周期到每 6 小时）。

---

## 7. 三级回滚与单向门（重要）

服务端 `SqliteD1.migrate` 有**单向门保护**：如果数据库 `PRAGMA user_version` **高于**当前运行代码的 `SCHEMA_VERSION`，服务会**拒绝启动**（抛错退出，systemd 反复重启失败）。

- 从 v4 升到 v5 后，数据库是 `user_version=5`；上一版旧代码（v1/v4 时代码，`SCHEMA_VERSION` 为 1 或 4）若只回代码不回数据库，启动必挂。
- `setup-ubuntu.sh rollback` 已内置**预检保护**：在调用 `systemctl stop` **之前**用 `{ readOnly: true }` 只读查询当前 DB `PRAGMA user_version`，并从 `${APP_DIR}.prev/server/sqlite-d1.ts` 正则读取 `SCHEMA_VERSION`：
  - 若 `DB user_version > .prev SCHEMA_VERSION` → **拒绝执行「只回代码不回 DB」**，以退出码 1 安全退出，打印 Level 2 指引；**服务未停、代码未换、数据库未改**。
  - 只有 `DB user_version <= .prev SCHEMA_VERSION`（例如 T-70 → T-70 hotfix 回退、或 T-70 自身没升 schema 的回退）才走原流程：停服 → 当前代码移到 `${APP_DIR}.failed` → `.prev` 换回 → 重装 unit/cron → 重启 → `/readyz` 200（失败自动换回原代码）。

### Level 0：功能级开关止损（秒级、不回代码、不回数据，首选）

当只有待办同步或路线 A 聊天出问题时，**不要急着回滚整个代码**，只关对应功能开关：

```bash
# 关闭待办同步（/v1/sync/* 返回 503 sync_disabled, Retry-After: 1800；账号/关系/踢球接口继续正常）
sudo sed -i 's/^SYNC_ENABLED=.*/SYNC_ENABLED=0/' /etc/maltese-relation.env
# 若线路 A 聊天也有问题，单独关闭（返回 503 chat_relay_disabled, Retry-After: 300）：
sudo sed -i 's/^CHAT_RELAY_ENABLED=.*/CHAT_RELAY_ENABLED=0/' /etc/maltese-relation.env

sudo systemctl restart maltese-relation
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor
```

`doctor` 会提示 `SYNC_ENABLED=0` / `CHAT_RELAY_ENABLED=0` 的当前状态但正常放行（数据库和账号服务照常工作）。客户端收到 503 会按 `retry_after` 退避并保留本地数据，恢复 `1` 后自动续传。

### Level 1：代码级回滚（仅当 DB `user_version` 未超过 `.prev` 支持版本，约 1–2 分钟）

```bash
# 先手动备份当前 DB
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh backup
# 执行回滚（自带 user_version 单向门预检）
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh rollback
sudo bash /opt/maltese-relation/deploy/setup-ubuntu.sh doctor
```

若脚本报「拒绝执行『只回代码不回 DB』」，**不要绕过它去手动改 `user_version`**，请走 Level 2。因为手改 `user_version=4` 不会删除 `0005` 建的三张 `sync_*` 表，也不会恢复被迁移改动的数据结构。

### Level 2：完整冷恢复回滚（代码 + env + 升级前旧版冷备 DB 三者一致回滚）

适用：已经执行过 v1/v4 → v5 迁移（`user_version` 已到 5），且需要退回不支持 v5 的旧版代码。
**风险声明（必须老板确认）**：用升级前的冷备 DB 覆盖当前库，会**丢失自升级备份时刻以来所有新写入的数据**（新注册/预置的账号、关系变化、配对、以及升级到 v5 后推送的待办变更 —— 注意待办本地客户端仍保留各自副本，重新同步前请谨慎评估）。务必先对当前现场做完整冷备！

```bash
TS=$(date +%s)
# 1) 停服并确认干净退出（checkpoint 落盘）
sudo systemctl stop maltese-relation
sudo systemctl is-active maltese-relation   # 必须 inactive

# 2) 保留当前事故现场（代码 + 整个 DB 数据目录 + env）——整目录拷贝，不用单文件 cp
sudo cp -a /var/lib/maltese-relation "/var/backups/relation-datadir-before-level2-$TS"
sudo cp -a /opt/maltese-relation "/var/backups/relation-app-before-level2-$TS"
sudo cp -a /etc/maltese-relation.env "/var/backups/relation-env-before-level2-$TS"

# 3) 恢复升级前准备好的同版本三件套（示例路径按实际升级前冷备位置替换）：
#    - 升级前冷备 DB 目录（停服冷备，含正确的 user_version=4/1 与全部 23/8 表；若目录内有 -wal/-shm 属停服冷备正常状态，SQLite 启动会重放，不要混用不同备份的 -wal）
#    - 旧版代码目录（如 /opt/maltese-relation.prev 若是旧版则可用，否则用事先保留的旧代码包）
sudo rm -rf /var/lib/maltese-relation.restore-tmp
sudo cp -a /var/backups/<升级前冷备目录>/maltese-relation /var/lib/maltese-relation.restore-tmp
sudo rm -rf /var/lib/maltese-relation
sudo mv /var/lib/maltese-relation.restore-tmp /var/lib/maltese-relation
sudo chown -R maltese:maltese /var/lib/maltese-relation
sudo chmod 700 /var/lib/maltese-relation

sudo rm -rf /opt/maltese-relation.old-level2
sudo mv /opt/maltese-relation /opt/maltese-relation.old-level2
sudo cp -a /var/backups/<升级前代码目录>/maltese-relation /opt/maltese-relation
# 如旧 env 与新 env 不兼容（如 HOST 非回环旧配置），用旧代码兼容的 env 覆盖或修正后再启动

# 4) 启动并验收（此时 doctor 的默认 v5 检查不适用旧版，直接查 /readyz 的 user_version 与登录）
sudo systemctl start maltese-relation
sleep 3
curl -fsS http://127.0.0.1:8787/readyz   # 方案 2 注意端口；user_version 应为旧版本号，db:"ok"
sudo journalctl -u maltese-relation -n 50 --no-pager
```

确认运行正常后，客户端侧如开启了同步且遇到游标超前（`cursor_ahead`），桌面端会自动游标归零重拉；若回滚了 DB 导致 `cloud_cleared` 或数据回退，在桌面设置面板确认同步状态后手动执行一次同步。

---

## 8. 故障排查表

| 现象 | 先查 | 原因与处理 |
| --- | --- | --- |
| `systemctl status` 反复 restart，journal 有 `ConfigError: plaintext HTTP requires a loopback-only listener` | `grep '^HOST=' /etc/maltese-relation.env` | 未配 TLS 时 `HOST` 写成了 `0.0.0.0` 或非回环地址；改 `HOST=127.0.0.1`，公网由 Nginx/Caddy 反代 |
| journal 有 `ConfigError` 指向 `TRUST_PROXY` | `grep -E '^(HOST\|TRUST_PROXY)=' /etc/maltese-relation.env` | `TRUST_PROXY=1` 时 `HOST` 也必须回环；保持 `HOST=127.0.0.1` 即可 |
| `Nginx` 启动报 `bind() to 0.0.0.0:8787 failed (98: Address already in use)` | `ss -lntp \| grep 8787` | Node 正监听 `127.0.0.1:8787`，Nginx 又绑 `0.0.0.0:8787` 冲突；按 §1.2 选方案 1（Nginx 绑内网 IP）或方案 2（Node 改 `PORT=18787`） |
| Nginx 启动报 `bind() to 119.91.31.134:8787 failed (99: Cannot assign requested address)` | `ip -4 addr` | CVM 公网 IP 是 1:1 NAT，本机网卡无此 IP；改 `listen <eth0内网IP>:8787;` 或 `listen 8787;` |
| 预置账号后客户端登录 503 `accounts_disabled` | `grep '^ACCOUNT_V2_ENABLED=' /etc/maltese-relation.env` | env 未开启 `ACCOUNT_V2_ENABLED=1`；补上并 restart（升级保留旧 env 时最易漏） |
| `POST /v2/auth/register` 403 `registration_disabled` | `ACCOUNT_V2_REGISTER_ENABLED` | **预期行为**：公网注册默认关闭；内测用 `provision-account.mjs` 离线建号，不要去开公网注册 |
| 预置脚本提示 `user_version` 过低或缺 `accounts`/`account_credentials` | `PRAGMA user_version`；服务是否启动迁移过 | 先用服务端 `main.ts` 启动一次完成迁移（≥v2），或传对 `--db` 路径 |
| 客户端 `/v2/auth/login` 间歇 429 | `retry-after` 头；`journalctl` 来源 IP | 每 IP 10 次/10 分钟、每账号 10 次/10 分钟限流；若多个用户共享出口 IP 或 XFF 未用 `$remote_addr` 覆盖会集中触发 |
| 登录成功但刷新后旧 token 请求 401 | 客户端本地保存的 `device_token` 是否更新 | `/v1/auth/refresh` 会**轮换 `device_token`**，必须保存响应里的新 token；桌面 `todo_sync` 已自动单飞处理 |
| 同步返回 503 `sync_disabled`（`retry_after: 1800`） | `/etc/maltese-relation.env` `SYNC_ENABLED` | 管理员开了 Level 0 止损或配置为 `0`；客户端按退避等待恢复 |
| 聊天返回 503 `chat_relay_disabled`（`retry_after: 300`） | `CHAT_RELAY_ENABLED` | 聊天中继总开关关闭；按需开启 |
| 同步 429 `rate_limited` | `device_id` 是否多窗口并发拉推 | 同步限流按设备 30 push/60s、60 read/60s；桌面前端已做单飞，检查是否多开了非主窗口跑桥（主窗口守卫已内置） |
| pull 返回 200 但 `reset_required: true, reset_reason: "cloud_cleared"` | 是否有人在 UI 执行过「清除云端数据」 | **预期保护**：桌面已自动暂停 push，等用户在设置面板确认恢复（`cloud_cleared` 确认），不要在未确认时强推本地旧数据 |
| pull 返回 `reset_required: true, reset_reason: "cursor_ahead"` | 客户端是否把 push 返回的 `todo_seq` 当成拉取游标 | `todo_seq` 只是诊断值；客户端只能按 pull 返回的 `next_seq` 更新游标。桌面 `todo_sync` 已按契约实现，自动游标归 0 全量重拉 |
| `/readyz` 外网访问返回里没有 `user_version` | 访问来源 IP / Nginx 是否保留来源 | 安全设计：非回环 socket 只返回 `{ok, db}`；本机用 `curl http://127.0.0.1:<PORT>/readyz` 才看到 `user_version:5` |
| `/readyz` 503 | `ls -l /var/lib/maltese-relation`、`df -h`、journal | 目录/文件属主须为 `maltese:maltese`、权限 700/600；磁盘满先清理旧日志或过期临时文件（别删 `node_modules`/备份外数据） |
| 413 `payload_too_large` | 请求体是否 >16KB | 契约硬上限；同步客户端按 ≤12KB、≤20 条装包并做 400/413 二分隔离；不要放宽 `MAX_BODY_BYTES` 超 16384 |
| `node:sqlite` / type-stripping 报错 | `node -v`、`readlink -f $(command -v node)` | 必须 Node ≥22.18；不在 `/root/.nvm` 下（`ProtectHome=true`）；用 `/usr/bin/node` 或 `/usr/local/bin/node` |
| 备份 cron 没跑 / 备份退出码 2 | `systemctl status cron`；`cat /etc/cron.d/maltese-relation-backup`；`/var/log/maltese-relation-backup.log` | 看 JSON 日志具体原因（`table count`、`user_version`、`integrity_check`、`foreign_key_check` 或 `required tables missing`）；不要为了备份成功去关校验，先修数据 |
| 回滚后 `.prev` 起不来 | journal 是否报 `user_version` 高于 `SCHEMA_VERSION` | 旧版脚本无单向门检查；用本版脚本会提前拒绝。已发生则立即用 Level 2 恢复升级前冷备 DB |

排障红线：不要把 `BOOTSTRAP_INVITE_CODE`、`Authorization`、任何 token、密码、恢复码或完整请求 body 贴到聊天群、issue、截图或工单里。

---

## 9. 安全与合规边界

- **明文 HTTP 仅限短期封闭内测**：必须配合腾讯云安全组源 IP 白名单（禁止 `0.0.0.0/0`），服务端仍只监听 `127.0.0.1`。链路上密码、token、待办标题、聊天内容均可能被嗅探/篡改，**正式收口 `https://` 后应及时删除公网 8787 明文规则并关闭客户端 `MALTESE_RELATION_ALLOW_BETA_CLEARTEXT`**。
- **公网注册默认关闭**：`ACCOUNT_V2_REGISTER_ENABLED=0`；内测账号由管理员在服务器本地用 `provision-account.mjs` 预置。
- **非 root 运行与 systemd 加固**：`User=maltese`、`ProtectSystem=strict`、`ProtectHome=true`、`NoNewPrivileges=true`、`UMask=0077`。
- **文件权限**：`/etc/maltese-relation.env` 600（root）、DB 与数据目录 700/600（maltese）、备份 600/700、备份日志 600。
- **聊天零落库**：路线 A 聊天中继会话仅存进程内存，正文 ≤60s 生命周期，回复后原文立即清零，ack/DELETE 即删；数据库中没有任何聊天正文表。但仍注意：进程重启会丢失在途聊天，内测 HTTP 下链路不保密。
- **限流与 IP 可信度**：`TRUST_PROXY=1` 只在 socket 为回环时生效，且只信 XFF 首段；Nginx 必须 `$remote_addr` 覆盖 XFF。直连公网（仅限非生产临时）必须 `TRUST_PROXY=0`。
- **响应安全头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex`。
- **变更纪律**：本次 T-70 交付只创建本地提交，不改版本号、不合并 `release`/`main`、不 push、不打 tag/Release；生产服务器上的任何升级都需老板在维护窗口确认后执行。

---

## 10. 验收清单（T-70 更新）

| 项 | 命令 / 方法 | 期望结果 |
| --- | --- | --- |
| 配置预检安全拦截 | 故意把 env 写 `HOST=0.0.0.0` 跑 `install` | 在停服前抛 `ConfigError` 退出码非 0，原服务持续 active、DB 不变 |
| 安装与迁移 | `sudo bash deploy/setup-ubuntu.sh install` | 退出码 0，`doctor` 通过，`/readyz`（回环）含 `"user_version":5,"db":"ok"` |
| Schema 表数 | 只读 `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'` | **26** 张表；含 `sync_items`、`sync_ops`、`sync_state`，`sync_state` 含 `tombstone_floor_seq` |
| 重启保留 | `systemctl restart maltese-relation` 后 `/readyz` | 账号与关系保留，重启后 `user_version=5` |
| 离线预置与登录 | `provision-account.mjs --name "测试"` 后 `POST /v2/auth/login` | 建号成功；登录 200 返回 `device_token`/`refresh_token`，能用该 token 调 `/v1/sync/pull` 200 |
| 公网注册默认关闭 | `POST /v2/auth/register` | 403 `registration_disabled` |
| 双路径兼容 | `GET /v1/sync/pull` 与 `GET /v1/sync/todos`、`POST /v1/sync/push` 与 `/v1/sync/todos/push` | 对应别名响应形状一致 |
| 同步 LWW / 幂等 / GC / 防回填 | 桌面或测试客户端推送+游标+清云端演练 | 重复 `op_id` 幂等、`stale`/`applied` 两态、`next_seq` 游标正常；`DELETE /v1/sync/data` 后旧游标收到 `cloud_cleared` |
| 聊天纯内存中继 | 手机/脚本 `POST /v1/chat-relay/messages` → 桌面 `poll`/`replies` → 手机 `GET` 取回复 → `ack` | 状态流转正确；`ack` 后 `GET` 404；非原设备 `GET` 404；数据库无聊天正文表/列；journal 无正文 |
| S3 冻结契约 parity 与全量单测 | 开发机 `relation-worker` 下 `E:\node.js\node.exe scripts/run-tests.mjs` | 全绿（294 tests / 294 pass，含既有 15 端点 parity；相对基线 `bf3deef` 净增 62 个测试：5 个新增文件 61 个 + `schema.test.ts` 新增 1 个；红线防篡改用例对照固定基线 `bf3deefe940c0cbf0bf0186082c0d8ca5b61cab4` 的哈希与名单断言，不依赖 `.git`，`git archive` 导出同样全绿） |
| `doctor` 正反例 | 正常 env 跑 `doctor`；`HOST=0.0.0.0` 跑 `DOCTOR_SKIP_HTTP=1 doctor` | 正常 0；异常非 0 且报对应 `ConfigError` 原因 |
| S4 16KB 与伪造 XFF | >16KB body；带伪造 `X-Forwarded-For` 高频登录 | 413 `payload_too_large`；XFF 伪造不绕过真实 IP 限流（Nginx 用 `$remote_addr` 覆盖） |
| 日志脱敏金丝雀 | 推送含特殊标记的待办标题与聊天正文后 `journalctl` | journal 中标记字符串、token、Bearer 出现次数为 0 |
| S5 备份 | `setup-ubuntu.sh backup` | 新文件 600，日志 `"tables":26,"user_version":5`，`integrity_check=ok`；v4 库默认拒绝且不留残留文件 |
| Level 0 / Level 1 回滚保护 | `SYNC_ENABLED=0` 重启；或模拟 `user_version=5` 而 `.prev` 为 `SCHEMA_VERSION=1` 跑 `rollback` | Level 0 返回 503 `sync_disabled`；rollback 安全拒绝且服务/代码/DB 零改动 |
| 回环 `/readyz` 隐私 | 外网访问 `/readyz` vs 本机 `curl 127.0.0.1` | 外网只见 `{ok, db}`；本机见 `user_version:5` |

---

## 11. 文件地图（部署后）

```
/opt/maltese-relation/
├── server/
│   ├── main.ts / config.ts / http-bridge.ts / sqlite-d1.ts / ip-gate.ts / security.ts / logger.ts
│   └── tools/provision-account.mjs   # T-70 新增：离线预置账号工具（纯 node:sqlite，无需 TS）
├── src/                  # 业务代码：index.ts / account-v2.ts / auth.ts / sync.ts / sync-validation.ts / chat-relay.ts ...
├── migrations/
│   ├── 0001_init.sql                 # 8 表（v1）
│   ├── 0002_pairing.sql              # 配对/凭据（v2）
│   ├── 0003_soccer.sql               # 踢球（v3）
│   ├── 0004_soccer_invitations.sql   # 踢球邀请（v4，累计 23 表）
│   └── 0005_sync.sql                 # T-70 同步 3 表（sync_items/sync_ops/sync_state），累计 26 表（v5）
├── deploy/
│   ├── maltese-relation.service
│   ├── maltese-relation.env.example  # 已更新为 HOST=127.0.0.1 + T-70 开关默认
│   ├── maltese-relation.cron.example
│   ├── backup.sh                     # 默认校验 >=26 表、uv>=5、关键表、integrity、外键；清理临时 WAL 边车
│   ├── make-bundle.sh
│   └── setup-ubuntu.sh               # install 停机前配置预检 + 自动 doctor；doctor 命令；rollback 单向门保护
├── package.json
├── tsconfig.json
└── README.md

/etc/maltese-relation.env                 # 600，root
/etc/systemd/system/maltese-relation.service
/etc/cron.d/maltese-relation-backup
/var/lib/maltese-relation/relation.sqlite # 600，maltese（WAL 模式，26 表，user_version=5）
/var/backups/maltese-relation/            # 700，root
/var/log/maltese-relation-backup.log      # 600，root
```

相关文档：

- 同步与聊天 HTTP 精确契约：`docs/android-todo-sync-protocol.md`
- Windows 桌面同步与代理白名单实现：`docs/desktop-todo-sync.md`
- 路线 A 端到端聊天桥与隐私边界：`docs/chat-relay-route-a.md`
