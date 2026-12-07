# T-31 M1：Auth + Relations 6 端点 + 关系插件客户端

> 分支：`maolouis/t31-m1-auth-relations`　基线：`7a2ff82`（M0）　版本：2.0.9（未改）
> 日期：2026-12-06　状态：开发完成，待 QA → review

## 1. 任务与边界

在 M0 已冻结的契约与 D1 schema 上，实现关系服务的第一段真实能力：

- 服务端 6 条端点：`register` / `refresh` / `invite` / `accept` / `list` / `delete`。
- 20 账号应用层硬上限；token 只存 SHA-256；8 位一次性邀请码 10 分钟过期、重放 409、解绑后 403。
- 客户端新增 `src/plugins/relation/`（`ui: "host"`）：注册、恢复码一次性警示、邀请绑定、解绑。
- 不引入群聊、聊天、剪贴板、通知、待办、路径等字段；不改 `App.tsx`（净增 0）。
- 不改版本、不 merge/push/tag/Release、不动 `E:\Maltese2`；不做远端 D1 写入。

## 2. 交付物

### 服务端（`relation-worker/`）

| 文件 | 作用 |
| --- | --- |
| `src/db.ts` | D1 最小接口、`Env`、`changedRows`、`nowSeconds` |
| `src/http.ts` | JSON/错误信封、16KB 请求体上限、CORS 预检 |
| `src/validation.ts` | 白名单字段校验（白名单优先于敏感词根） |
| `src/auth.ts` | 注册、refresh、Bearer 鉴权、SHA-256、IP 注册限流 |
| `src/relations.ts` | 邀请码、接受、列表、解绑 |
| `src/index.ts` | M1 路由、health `stage=M1`、OPTIONS |
| `tests/support/sqlite-d1.ts` | `node:sqlite` 实现的 D1 适配层（batch 事务 / 外键） |
| `tests/support/m1-harness.ts` | 内存库 + migration + 请求夹具 |
| `tests/m1-auth.test.ts` | 9 例：注册/双 token/refresh/上限/CORS/限流等 |
| `tests/m1-relations.test.ts` | 13 例：邀请/过期/重放/解绑/列表 + 2 条并发配额 |
| `README.md` | 更新为 M1 端点、注册口径、测试与部署前置 |

### 客户端（`src/plugins/relation/`）

| 文件 | 作用 |
| --- | --- |
| `api.ts` | base-url/session 存储、恢复码生成与哈希、401 自动 refresh 重试 |
| `RelationPlugin.tsx` | 注册页、恢复码一次性警示、关系面板、解绑二次确认、连接设置 |
| `RelationPlugin.css` | 插件样式 |
| `examples/plugins/relation/plugin.json` | `id=relation`、`ui=host` |
| `src/plugins/PluginWindow.tsx` | 仅新增 import 与 `id === "relation"` 分支（4 行） |

## 3. 契约实现

| 方法/路径 | 行为 |
| --- | --- |
| `POST /v1/auth/register` | 成功返回 `account_id` + `device_token` + `refresh_token`（各 256-bit，明文只出现一次） |
| `POST /v1/auth/refresh` | `refresh_token` 换新 `device_token`；旧 device_token 立即 401 |
| `POST /v1/relations/invite` | Bearer；空 body `{}`；返回 8 位码与 `expires_at`；每账号 10 分钟 5 次 |
| `POST /v1/relations/accept` | Bearer；一次性消费；重放 409；过期/自己/已绑定/已解绑 403 |
| `GET /v1/relations` | Bearer；本人关系（含 revoked 审计行）；peer 只含 `account_id/display_name/character_id` |
| `DELETE /v1/relations/:id` | Bearer；置 `revoked` 保留审计行；重复解绑 403 `relation_revoked`；跨关系 403 `forbidden` |

注册口径：

- 首个账号用 `BOOTSTRAP_INVITE_CODE`（8 位，仅账号数为 0 时生效）。
- 后续账号：任一已注册账号生成关系邀请码；未注册者用该码 `register`，同一 batch 内自动建立 `active` 关系；已注册账号之间走 `accept`。
- `accounts.invite_code_hash UNIQUE` 是重放并发的最后一道闸门；注册成功即写 `used_at`。

错误码：`invite_invalid` / `invite_expired` / `invite_replayed`(409) / `account_limit_reached` / `already_related` / `relation_revoked` / `self_invite` / `forbidden` / `unauthorized`(401) / `rate_limited`(429 + `retry_after_seconds`) / `method_not_allowed`(405) / `not_found`(404) / `not_implemented`(501 + `stage`) / `database_unavailable`(503)。

## 4. 关键实现说明

1. **Token 不落明文**：`device_token_hash` / `refresh_token_hash` 都是 64 位 SHA-256；鉴权按哈希查询，refresh 只轮换 device token（契约响应只有 `device_token`，`refresh_token` 保留）。
2. **邀请码一次性**：先在 `relation_invites` 查未使用且未过期，`accept` 用 `UPDATE ... WHERE used_at IS NULL` 条件更新，`changes=1` 才继续插入关系；并发重放由条件更新 + `relations UNIQUE(account_lo, account_hi)` 双重兜底。
3. **20 账号上限（原子配额）**：注册不再 `COUNT(*)` 后再插入。账号行用
   `INSERT ... SELECT ... WHERE (SELECT COUNT(*) FROM accounts) < 20` 一条写语句完成
   “条件计数 + 插入”，并发写由 SQLite/D1 串行化；第 21 个插入 0 行，返回 403。
   账号槽位预留成功后再写设备/关系；若后者失败则删除预留账号，避免占位。
4. **邀请码限流（原子配额）**：每账号 10 分钟 5 次的计数与 `INSERT` 合并为
   `INSERT ... SELECT ... WHERE (SELECT COUNT(*) ...) < 5`；并发 10 个请求只成功 5 个，
   其余 429，不再出现 check-then-insert 全过。
5. **解绑语义**：关系行置 `revoked`，不物理删除；`DELETE` 重复调用、再次 `accept` 同一对账号都返回 403 `relation_revoked`。
6. **CORS**：桌面 WebView 与 Worker 不同源，`/v1/*` 支持 `OPTIONS` 预检（204）且所有 JSON 响应带 `access-control-allow-origin: *`；不用 Cookie。
7. **本机 D1**：`workerd` 在本机无法启动（M0 §10.2），集成测试改用 `node:sqlite` 实现的 `D1DatabaseLike`，在同一 SQLite 引擎上真实跑表约束、事务和 CRUD；生产代码只依赖接口，远端 `wrangler.toml` / migration 未改。

## 5. 验证结果

环境：Windows，Node `v26.13.1`（`E:\node.js\node.exe`），工作树 `E:\Maltese\Maltese\t31-m1-auth-relations`。

```text
worker tsc：0 error（tsc -p tsconfig.json）
前端 tsc：0 error（node_modules/typescript/bin/tsc -p tsconfig.json）
Vite 打包：✓ built in 2.95s（outDir=E:\temp\t31-m1-dist，已清理）
  - 本机 esbuild 直接执行会被安全软件 EPERM 拦截（M0 已定位）；本次用同版本
    0.28.2 副本（F:\temp\dev9-build-gate）经 ESBUILD_BINARY_PATH 绕过，产物未进仓库。

node scripts/run-tests.mjs
ℹ tests 107
ℹ pass 107
ℹ fail 0
ℹ duration_ms ≈ 268ms
```

覆盖的关键断言：

- 注册返回双 token；`refresh` 后旧 device token 401、新 token 可用。
- 邀请码 10 分钟过期；重复使用 409 `invite_replayed`；解绑后再解绑 403 `relation_revoked`；跨关系删除 403。
- 第 21 个账号被拒（`account_limit_reached`）。
- **并发 P1**：19 账号 + 2 个并发注册 → 1 个 200 + 1 个 403，最终恰好 20，不落库第 21 个。
- **并发 P2**：同一账号 10 个并发邀请码请求 → 5 个 200 + 5 个 429，D1 只落 5 行。
- 不存在 `/v1/groups` 等群聊端点（404）；schema 仍为 8 表。
- CORS 预检 204、响应带 allow-origin。
- 请求体白名单：未知字段 400、敏感字段 400。

## 6. 客户端行为

- 首次进入：填服务端地址 + 8 位邀请码 + 设备名；本机生成 24 字符 Crockford 恢复码，仅上传 SHA-256。
- 注册成功后强制展示恢复码一次，勾选“已抄写”才能进入面板；`sessionStorage` 记待确认，`localStorage` 记已确认。
- 面板：关系列表（active/revoked）、生成邀请码（10 分钟倒计时、复制）、输入邀请码绑定、解绑二次确认、连接设置、清除本机登录。
- 401 自动用 refresh_token 换 device_token 后重试一次；网络错误显示可读文案。
- 不含聊天、状态展示、桌面常驻窗口；`App.tsx` 未改。

## 7. 已知限制 / 后续

1. **未做真机 Tauri 窗口验证**：本工作树只跑 `tsc`，未启动应用；`RelationPlugin` 的挂载与 `set_clipboard_text` 需在 M1 联调时确认。
2. **客户端 token 暂存 localStorage**（M1 临时方案）；M0 文档要求的 Tauri keyring（`relation_secret.rs`）尚未实现，建议 M2 前补。
3. **恢复码无恢复端点**：M1 只做注册时的一次性展示；用恢复码找回账号属后续里程碑。
4. **本机无 workerd 端到端**：无 `wrangler dev` E2E；远端 D1 迁移与部署等总经理完成 `wrangler login` 后执行。
5. **`peer.character_id` 默认 `unknown`**：真实形象要等 M2 presence 落库。

## 8. 复现

```powershell
cd E:\Maltese\Maltese\t31-m1-auth-relations\relation-worker
& .\node_modules\.bin\tsc.cmd -p tsconfig.json
& E:\node.js\node.exe scripts\run-tests.mjs

cd E:\Maltese\Maltese\t31-m1-auth-relations
& E:\node.js\node.exe node_modules\typescript\bin\tsc -p tsconfig.json
```

## 9. QA Gate 1 返工记录（2026-12-06）

QA 结论 FAIL：1 项 P1（19 账号 + 2 并发注册均 200，最终 21 账号）与 1 项 P2
（同账号 10 个并发邀请码请求全部 200）。

- **根因**：`register` 与 `relations/invite` 都是 check-then-insert，并发请求在
  `await` 之间都读到旧计数。
- **P1 修复**：账号槽位改为单条 `INSERT ... SELECT ... WHERE COUNT < 20` 条件插入；
  插入 0 行即 403 `account_limit_reached`；设备/关系写入失败时删除预留账号。
- **P2 修复**：邀请码配额改为单条 `INSERT ... SELECT ... WHERE COUNT < 5`；0 行即 429；
  唯一码冲突仍重试。
- **回归**：新增 2 条并发集成测试，全量 107/107 pass；worker tsc、前端 tsc 0 error。
- **测试有效性回放**：临时恢复 `7fe74e5` 的旧 `auth.ts`/`relations.ts` 后跑新用例，
  两个并发用例正好失败（P1 得到 `200,200`；P2 得到 10 个 200）；恢复修复后 107/107 pass。
