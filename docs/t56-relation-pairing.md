# T-56：双向配对、账号 v2 与客户端接入

T-56 把关系插件的单方邀请（`/v1/relations/invite|accept`）换成**必须双方同意**的配对，并把账号从「邀请码 + 设备令牌」升级为独立注册/登录/找回。旧入口在服务端返回 `426 upgrade_required`，客户端不再调用。

## 1. 配对状态机

```
（A 生成 10 位码）──> B: POST /v1/pairing/claims {code}
                        候选 waiting_reciprocal（只有 B 想配）
A: POST /v1/pairing/claims {B 的码}
                        候选 awaiting_confirmations（两个方向都到位）
两端各自 POST /v1/pairing/candidates/:id/confirm
                        双方都确认 → 同一事务写 relations + 候选 active
```

终态：`cancelled` / `rejected` / `expired` / `blocked`。**没有任何单方绑定路径**：只 claim 不 confirm、只 confirm 一次都不会产生关系。

并发与原子性：

- 每次状态变化都是单条条件 `UPDATE`/`INSERT … SELECT`（带 `WHERE state = …`），并放在同一个 `db.batch`（SQLite `BEGIN IMMEDIATE`）里；并发请求只有一个能改到行。
- 配对码一次性：`pair_requests.code_id` 唯一 + `pair_codes.used_at` 条件更新。
- 关系写入与候选置 `active` 在同一批次：先 `UPDATE … state='active' AND relation_id IS NULL`，再 `INSERT relations … SELECT … WHERE state='active' AND relation_id IS NULL`，最后补 `relation_id`（避免外键先于关系行）。
- `active_partners` 占位与拉黑检查仍由 `0002_pairing.sql` 的触发器负责，失败整批回滚。

幂等与防猜码：

- claim 的幂等键优先取 `idempotency-key` 头（`^[A-Za-z0-9_-]{8,64}$`），否则用请求体哈希 `h:<sha256>`；同键同体返回首次响应，同键不同体 → `409 idempotency_mismatch`。客户端可以不带头，靠请求体哈希自然幂等。
- 猜码限流：每账号 10 次 / 10 分钟、每 IP 30 次 / 10 分钟（持久在 `rate_limits` 表，`429` + `Retry-After`）。码空间 32^10、10 分钟过期、一次使用。
- 候选 TTL 900 秒，惰性过期（读/写路径把超时候选落 `expired`，不依赖后台任务）。

错误码：`pairing_disabled`(503)、`invalid_configuration`(503)、`pair_code_invalid`/`self_claim`/`blocked`/`relation_revoked`(403)、`pair_code_replayed`/`already_related`/`active_relation_exists`/`candidate_state_conflict`/`idempotency_mismatch`(409)、`candidate_not_found`(404)、`invalid_format`/`unknown_field`/`missing_field`/`invalid_type`(400)、`rate_limited`(429)。

配对码字母表为 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（去掉 I/L/O/U，**不含 0 和 1**），长度 10，服务端只保存 HMAC，明文只在生成响应里出现一次。

## 2. 账号 v2

`ACCOUNT_V2_ENABLED=1` 时开放：

- `POST /v2/auth/register`：`display_name` + `device_name` + `password`，不再需要邀请码；返回设备令牌、刷新令牌与**一次性恢复码**。
- `POST /v2/auth/login`：`account_id` + `device_name` + `password`。
- `POST /v2/auth/recover`：`account_id` + `device_name` + `password` + `recovery_code`（64 位十六进制 sha256），成功后轮换凭据并撤销该账号旧设备。
- `POST /v2/auth/attach`：旧账号（只有设备令牌、没有密码）用当前设备令牌认证后设置密码并领取恢复码；已有凭证的账号必须同时给 `current_password`。

密码用独立盐的 PBKDF2-SHA256（210000 次），恢复码只存 SHA-256。首账号仍可用 `BOOTSTRAP_INVITE_CODE` + `/v1/auth/register` 引导注册，其余旧注册路径一律 `426`。

## 3. 拉黑、举报与设备撤销

- `POST /v1/blocks/:id`：一个批次里写方向性 block、把待配对候选置 `blocked`、消费待投递 RTC 信令、关闭 RTC 会话、撤销 active 关系；触发器阻止被拉黑双方重新激活。
- `POST /v1/reports`：只接受 `harassment|spam|impersonation|other`，证据由服务端按关系/候选记录生成，不接受聊天内容。
- `GET /v1/admin/reports`、`POST /v1/admin/reports/:id`：需要 32 字节随机值的 64 位小写十六进制 `REPORT_ADMIN_TOKEN`，列表与状态变更写审计表。桌面客户端不经过这两个接口。
- `DELETE /v1/devices/:id`：只允许撤销自己账号的设备；撤销后刷新令牌不再可用。

## 4. 服务端配置（Node）

默认 `HOST=127.0.0.1`、`PORT=8787`，`PAIRING_ENABLED` 与 `ACCOUNT_V2_ENABLED` 默认关闭。启用配对需 `PAIRING_HMAC_SECRET` ≥ 32 字节（不得入库、不得进日志）。`TLS_CERT_PATH` + `TLS_KEY_PATH` 成对配置后启用 TLS（最低 TLS 1.2）；非回环监听必须配 TLS，否则 `ConfigError("HOST", "plaintext HTTP requires a loopback-only listener")`。`TRUST_PROXY=1` 仅允许回环监听，且反向代理必须覆盖转发地址头。`MAX_ACCOUNTS` 0–1e6（0 = 不限）。

## 5. 客户端（Rust 代理 + 插件 UI）

`src-tauri/src/relation_proxy.rs`：

- 端点 **HTTPS-only**。生产构建不内置公网地址，未配置时返回 `CONFIG-02`；明文 `http://` 只允许本机回环主机（127.0.0.0/8、::1、localhost），且必须显式设置开发开关 `MALTESE_RELATION_ALLOW_INSECURE_LOOPBACK=1`（此时才回落到 `http://127.0.0.1:8787`）。
- 白名单从 15 条旧端点改为 27 条 T-56 端点：`/health`、v2 账号四个入口、`/v1/auth/refresh`、配对码/claims/candidates/confirm|cancel|reject、relations、blocks、reports、devices、presence、RTC、reminders。旧 `invite|accept` 与 `/v1/admin/reports` 不在白名单（前端无法借转发访问）。
- 方法、查询串（只允许 `since_seq` 且限于 presence/RTC 读取）、路径长度、请求体 16 KiB、响应 64 KiB、无重定向、无系统代理都保持原策略。

`src/plugins/relation/`：

- `AccountPanel.tsx`：注册 / 登录 / 找回 / 旧账号接入四个标签；密码不落盘，恢复码只显示一次。
- `PairingPanel.tsx`：生成/替换/作废配对码、输入对方码、配对请求列表（等待对方、等待双方确认、确认、取消），状态全部以服务端为准。
- `RelationPlugin.tsx`：关系列表支持解绑、拉黑、举报；`RelationPlugin.css` 增加标签页与行内操作样式。
- 文案走 `src/i18n` 的 `relation` 段，中英文同步（`zh-CN.ts` / `en.ts` / `types.ts`）。

## 6. 迁移与回滚

`0002_pairing.sql` 保留现有账号、设备、关系与提醒记录，并按现有 active 关系为两端账号建立占位；旧库中拥有多条 active 关系的账号全部保留，且在最后一条解除前持续占位。启动迁移器升到 `user_version 2`，拒绝更高版本；空库先建 v1 再执行 v2，老库在单次事务里执行 v2。

迁移前先做一致性备份；回滚必须停止写入并从备份恢复，备份后的写入不会保留。不要用旧版服务对新库恢复写入。

## 7. 已知限制

- 桌面端管理员审核举报仍需服务端运维侧调用（`REPORT_ADMIN_TOKEN`），没有桌面管理 UI。
- 配对候选的过期是惰性清理，长期不访问的库仍会保留历史候选行（有索引，不影响读写）。
- 明文 HTTP 仅用于本地联调；对外必须 `https://` 且证书受信。
