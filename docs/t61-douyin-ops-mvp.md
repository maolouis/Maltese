# T-61（2.1.1 精简 MVP）：抖音 AI 只读指令 + 回复提案确认状态机

> 老板拍板（Item #184 e2921）：2.1.1 先做精简 MVP —— 只读指令、提案-确认-取消/过期状态机、
> 禁用旧的仅靠调用方自证 `confirmed` 的写命令；**真实回复待兼容 CLI**（支持 `comment list` /
> `comment reply` 且能真实确认回读的版本）。

## 1. 边界与目标

- **零未确认提交**：AI、桌宠聊天、评论区只能读数据或生成提案；任何 `--yes` 写调用只可能
  发生在主人在插件面板「AI 回复提案」确认卡里核对并勾选、点击「确认并发送」之后。
- **零自动实发评论**：前端没有 `useEffect` 自动 confirm/submit，后端状态机没有后台自动提交；
  提交失败/超时/不确定一律不自动重试。
- **旧写命令封禁**：`douyin_cli_comment_reply` 仍保留命令名以给出明确错误，但不再接受调用方
  自证 `confirmed`，固定返回 `LEGACY_WRITE_DISABLED`，不访问 CLI、不发送任何内容。
- **CLI 能力缺口如实暴露**：能力探测不到 `comment list` / `comment reply` 时返回
  `CLI_COMMENT_UNSUPPORTED`；可以看数据与待确认提案，真实回复保持禁用并提示兼容版本要求。

## 2. AI 指令协议：`maltese.douyin-ops/1`

信封：

```json
{
  "protocol": "maltese.douyin-ops/1",
  "ingress": { "source": "pet-chat", "requestId": "chat-..." },
  "command": { "action": "videos.list" }
}
```

- 入口命令：`douyin_ops_ai_command`，只接受 `main` / `pinned` 窗口（桌宠聊天与固定页）。
- `ingress` 必须是 `source="pet-chat"` 且 `requestId` 为 1–128 位 `[A-Za-z0-9_.:-]`，否则
  `NON_INTERACTIVE_STRICT` / `INVALID_ARGUMENT`；协议不符返回 `UNSUPPORTED_PROTOCOL`。
- 白名单 action：
  - `videos.list`（`count` 可选）
  - `comments.list`（`video` 默认 `latest`，`pageSize`、`pageToken` 可选）
  - `reply.propose`（`text`、`video`、`commentId` / `commentAuthor`）
- 禁止 action：`reply.confirm`、`reply.submit`、`reply.readback`、`comment.create`、
  `video.publish` 等 → `ACTION_NOT_ALLOWED`。
- `command` 使用 `deny_unknown_fields`：额外字段（`confirmed`、`autoSubmit`、`publish`、
  `source` 等）直接 `INVALID_ARGUMENT`，不能借 AI 信封夹带写开关。
- 技能注册表（`src/petSkills.ts` + `src/douyinAiSkill.ts`）只注册 `douyin_ops_read`、
  `douyin_reply_propose` 两个动作；`SKILLS` 中没有 confirm/submit/publish 动作。
- 桌宠聊天（`src/PetChat.tsx`）每次调用生成 `chat-<时间戳>-<随机>` requestId 透传进 ingress；
  回复结果强制带「待确认提案……请到『抖音运营』面板核对并点确认，我没有直接发送」。

## 3. 提案状态机

状态：`proposed` → `confirmed` → `submitting` → `submitted_verified` /
`submitted_unverified` / `submit_unknown` / `failed`；另有 `blocked`（confirmed 下提交前
复核失败，`sendAttempted=false`）、`cancelled`、`expired`。

- **TTL**：提案总有效期 600s；确认后到提交开始 120s；过期即 `expired`
  （错误码 `PROPOSAL_EXPIRED` / `CONFIRM_WINDOW_EXPIRED`），都不能再提交。
- **确认**：`douyin_ops_confirm_proposal(proposalId, snapshotDigest)`；`snapshotDigest` 覆盖
  账号、作品、评论原文摘要、回复全文摘要、创建/过期时间；不一致返回 `CONFIRMATION_MISMATCH`。
  窗口只允许 `main` / `plugin` / `pinned`。
- **取消**：`proposed` / `confirmed` 可由 `douyin_ops_cancel_proposal` 取消；`submitting`
  及终态不能取消；`proposed` 被同目标新提案替换时旧提案标 `SUPERSEDED`。
- **单次消费**：`confirmed → submitting` 在提案锁内原子完成；并发 submit 只有一个赢家，其余
  返回 `SUBMIT_IN_PROGRESS` / `ALREADY_SUBMITTED`。
- **内存存储**：重启即清空，旧提案 ID 一律 `PROPOSAL_NOT_FOUND`（fail closed），避免陈旧
  已确认提案在重启后被提交。
- **视图脱敏**：`ProposalView` 不暴露 `account_open_id`，只展示账号昵称；审计日志只写
  账号 sha256 前 16 位与回复文本 sha256，不存原文/open_id。

## 4. 唯一写路径与提交前复核

- 唯一写函数：`src-tauri/src/douyin_open_cli.rs` 的 `execute_comment_reply`，只有这里拼接
  `command reply ... --yes`；不接收 `confirmed` 参数。
- `src-tauri/src/douyin_ops_commands.rs` 的 `submit_proposal_with` 顺序：
  1. 校验窗口白名单、`confirmed` 状态、`now < expiresAt` 且 `now < confirmedAt + 120s`；
  2. 校验插件仍安装且未停用（复用 `plugins::list_plugins` + `pinned_window::disabled_plugins`）；
  3. 重探 `comment list / comment reply` 能力；
  4. `auth status` 校验登录、无过期/重授权、`open_id` 与提案账号一致；
  5. 重新读取作品评论（最多 3 页 / 100 条），校验目标评论存在、作者与正文摘要未变，
     并记录提交前匹配基线（cid 列表 + 数量）；
  6. 校验回复文本 1–500 字与 `replyDigest` 一致；
  7. 原子消费 `confirmed → submitting`，写提交基线；
  8. 在全局写锁内调用唯一写命令，随后只读回读（立即 1 次 + 3s/8s 重试）。
- 任一步失败在写前：`confirmed → blocked`（`sendAttempted=false`，不调用 CLI 写命令）。
- CLI 写路径错误分类（QA F1 修复）：`{"ok":false,"error":{"code":...}}` 只有明确业务拒绝
  （`AUTH_REQUIRED` / `AUTH_PENDING` / `AUTH_REFRESH_FAILED` / `INVALID_ARGUMENT` /
  `PERMISSION_DENIED` / `FORBIDDEN` / `SCOPE_MISSING` / `RATE_LIMITED` / `TOO_MANY_REQUESTS` /
  `RISK_CONTROL` / `CONTENT_REJECTED` / `CONTENT_BLOCKED` / `PARAM_INVALID` / `NOT_FOUND` /
  `COMMENT_NOT_FOUND` / `VIDEO_NOT_FOUND` / `ACCOUNT_MISMATCH`）以及带 `data.err_no` 的抖音业务
  拒绝 → `failed`；`REQUEST_TIMEOUT` / `REQUEST_CANCELED` / `NETWORK_ERROR` / `CLI_TIMEOUT` /
  `WRITE_OUTCOME_UNKNOWN` 及任何未列举的新错误码一律 `uncertain` → `submit_unknown`
  （文案「提交结果未知…不要重复发送」），不自动重试、写调用次数仍为 1。
- `failed` 终态保留 CLI 原始错误码（`submission.errorCode` / 审计 `errorCode`，如
  `AUTH_REQUIRED`、`ERR_NO_<n>`）、映射后的友好文案与 CLI 错误体里的 `logId`；`submit_unknown`
  同样保留 `logId`（如有）。

## 5. 回读判定（只有唯一证据才报 `submitted_verified`）

- 有回执 ID（只认 `reply_comment_id` / `reply_cid` / `new_comment_id` / `cid` /
  `comment_id` 及嵌套 `data.data` / `reply_comment` 对象，不读 `reply_id`）：在目标评论
  `reply_comment[]` 中唯一命中才 verified。
- 无回执：按「规范化文本（空白/标点/大小写归一后全文相等）+ 作者昵称」匹配，相对提交前基线
  必须**新增且唯一**；目标评论缺少 `reply_comment[]` 明细或数量已对不上时保持
  `submitted_unverified`。
- 回读失败/缺证据：`submitted_unverified`（文案提示「切勿重复发送」）或 `submit_unknown`
  （提示「不要重复发送」）；二者都可手动「重新回读」，重读只调用 `comment list`，绝不重发写请求。
- 回读只会升级不会降级（`submitted_unverified` / `submit_unknown` 查到唯一证据后升级为
  `submitted_verified`）。

## 6. 审计

- 文件：`<data_root>/douyin-open-cli/douyin-ops-audit.jsonl`，超过 1 MiB 轮转为 `.jsonl.1`。
- 记录 `reply.propose` / `reply.confirm` / `reply.cancel` / `reply.submit` / `reply.readback` /
  被拒 AI 请求 `ai.<action>`；拒绝事件 `stateTo="rejected"`。
- 每条审计带 `sendAttempted`：`blocked`、取消、未进入写路径的拒绝为 `false`，进入过唯一写出口
  的终态（verified / unverified / unknown / failed）为 `true`。
- 拒绝事件覆盖：非白名单窗口调用 AI 入口、面板提案失败，以及 confirm / cancel / submit /
  readback 的状态拒绝、摘要不匹配、过期与窗口拒绝都会写 rejected 审计，并带真实 `stateFrom`
  （重复确认记 `confirmed`，取消/回读记提案实际前态）与提案脱敏元数据（提案存在时）。
- 只存账号哈希与回复文本 sha256，不存 open_id 与回复原文。

## 7. 前端交互

- 新增 `DouyinReplyProposals.tsx`：展示提案列表（状态徽标、倒计时、拦截提示）与确认卡
  （发送账号、作品、目标评论、来源、有效期、原评论、回复全文、必选勾选框、确认并发送 /
  取消提案 / 重新回读）。
- `DouyinCommentsDialog.tsx`：评论区只负责拉评论、起草文本并调用 `proposeReply` 生成提案；
  不再直接调用任何回复写命令，提案生成后由父面板聚焦打开确认卡。
- `DouyinOpenCliPlugin.tsx`：接入提案区；监听 `douyin-proposal-created` /
  `douyin-proposal-updated` 事件，轮询列表兜底；保留 `usePluginSettingsRequest`、
  内部设置卡 `data-plugin-settings`、`document.hidden` 自动刷新等既有契约。
- `DouyinOpenCliPlugin.css`：提案卡与内部设置卡沿用插件中心 card hover 规范——
  `hover` / `focus-within` / `focus-visible` 等效、操作按钮始终在正常文档流且可见、
  `@media (hover: none), (pointer: coarse)` 触屏加高按钮并去掉位移、
  `prefers-reduced-motion` 去掉过渡动画。
- 旧 `douyinApi.replyComment` 已移除；`describeDouyinError` 覆盖 `LEGACY_WRITE_DISABLED`、
  `CLI_COMMENT_UNSUPPORTED`、`NON_INTERACTIVE_STRICT`、`ACTION_NOT_ALLOWED`、`PROPOSAL_*` 等；
  `CONFIRMATION_REQUIRED` 文案为「这次提交还没有经过确认，已拒绝、未发送。」（提案不会被取消）。

## 8. 已知未覆盖 / 后续

- **真实 CLI 回复待兼容版本**：当前公开 CLI 没有可用的 `comment list` / `comment reply` 或
  无法真实回读回复明细；真实发送端到端验收需等支持 comment 与真实确认回读的 CLU 版本，
  届时用真账号重新跑提交、回读与审计验收。
- 不开放一级评论、投稿/发布、气泡内直接确认；T-62 气泡只能跳转/通知到面板确认。
- 状态只在内存中，重启后旧提案全部失效；持久化提案与审计归档增强不在 2.1.1 范围。
- 确认卡界面通过类型检查、静态契约测试与状态机单测覆盖；实机 UI 冒烟需等兼容 CLI 到位后补。

## 9. 验证矩阵（本地）

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `node --test tests/t61-douyin-ops-proposals.test.mjs` | 10/10 通过 |
| 全量 Node 单测（Node v26.13.1，96 个文件） | 715/715 通过 |
| `node scripts/verify-architecture.mjs` | 通过（158 模块，`petSkills.ts` 868 行 ≤ 900） |
| `cargo check --locked --offline --lib` | 通过 |
| Rust `douyin_ops` 单测 | 49/49 通过 |
| Rust `douyin_open_cli` 单测 | 42/42 通过 |
| Rust `douyin` 过滤全量单测 | 120/120 通过 |