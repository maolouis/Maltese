# 视频评论确认气泡与情绪联动（T-62 S3）

本轮范围：视频内容情绪 → 桌宠表情/动作 **overlay 联动**，以及自动评论的 **提案 → 确认 → 才发送 / 取消、过期、关闭一律不发送** 气泡与状态机。S3 仍保持视频评论 `Strict` 红线：不新增、不放开任何 chat/agent 工具权限，确认按钮只调用专用 `decide_video_comment`（只认 `proposalId`，不接收任意文本/URL，不过工具权限层）。

## 1. 配置开关

- 前端 `VideoConfig` / Rust `video::config::VideoConfig` 新增 **`commentConfirm: bool`（默认 `false`）**；`commentDryRun` 仍默认 `true`。
- 面板位置：刷视频插件高级设置 → 开启「自动评论」且关闭「仅预演评论」后出现：
  - **每条评论先弹气泡确认（不点「发布」绝不发送；受 10 分钟间隔与免打扰时段限制）**
  - 原有「我已确认本次…自动发布真实评论」二次确认不变。
- 运行中可通过 `video_update_config` 切换 `commentConfirm`；但若当前会话已授权实发，运行中不允许把逐条确认关掉（Rust `update_config` 直接拒绝 `SESSION_RUNNING`，需停止后重开）。
- 提案流程只在 `!effective_dry_run && config.comment_confirm` 时启用；预演模式永远不进入 pending，也不会出现发布按钮。

## 2. Rust 确认闸门（`src-tauri/src/video/session.rs`）

```text
模型生成/清洗评论
  → effective_dry_run? ──是──▶ 原预演气泡，不发送
  → config.comment_confirm? ──否──▶ 原实发路径（仍受 live_comment_permitted 二次复核）
  → 创建唯一 PendingCommentProposal（proposal-{run_id}-{ms}-{seq}，TTL 60s）
  → emit video-comment-proposal { proposalId, sessionId, text, title, url, itemKey, description, tags, expiresAt, previewOnly:false, ... }
  → 250ms 轮询 oneshot + comment_run_active + expiresAt
      ├─ Approve  → 清 pending → 再次 live_comment_permitted 复核 → 原提交/回读路径（结果带 proposalId）
      ├─ Decline  → 日志 COMMENT_DECLINED + cancelled 气泡，return（submit=0）
      ├─ Expired  → 日志 + cancelled 气泡，return（submit=0）
      └─ SessionStopped / task abort → drop guard 清 pending，return（submit=0）
```

- `PendingCommentProposal { proposal_id, run_id, session_id, expires_at_ms, sender: Option<oneshot::Sender<ProposalDecision>> }`。
- `#[tauri::command] decide_video_comment(app, proposal_id: String, approve: bool) -> ProposalDecisionResult`：
  - 无 pending → `{ accepted:false, reason:"already-decided" }`；
  - `proposalId` 不匹配 → `{ accepted:false, reason:"not-found" }`；
  - 已过期 → 清 pending 返回 `expired`（sender drop，任务侧按过期收尾）；
  - 已停止 → `session-stopped`；
  - 成功发送决定后第二次调用返回 `already-decided`（幂等）。
- 任务侧 `ProposalSlotGuard` 在 abort/drop 时清理属于自己的 pending；同一时刻最多 1 条待确认提案（已有 pending 时新评论记 `COMMENT_DECLINED reason=pending-exists` 不发送）。
- 结果气泡 `video-comment-bubble` 的 `posted / failed` 追加 `proposalId`；`cancelled` 带 `{ proposalId, reason, text }`。日志新增 `COMMENT_PROPOSAL / COMMENT_CONFIRMED / COMMENT_DECLINED`。

## 3. 前端提案门控（`src/plugins/video/commentPolicy.ts`）

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `COMMENT_PROPOSAL_INTERVAL_MS` | `10 * 60_000` | 两次提案气泡最小间隔 10 分钟 |
| `COMMENT_PROPOSAL_DAILY_LIMIT` | `10` | 每日提案上限 |
| `COMMENT_PROPOSAL_TTL_MS` | `60_000` | 与 Rust pending TTL 对齐 |
| `COMMENT_SESSION_LIMIT` | `10` | 单会话提案上限（复用评论上限） |

`canShowCommentProposal(state, now)` 固定短路顺序：`disabled → plugin-disabled → bubble-off → queued-behind-pending → expired → quiet-hours → duplicate-url → session-limit → daily-limit → interval`，命中即拒绝并在证据里记 `COMMENT_DECLINED`，同时调用 `decide_video_comment({ approve: false })` 释放 Rust pending 槽位（未确认绝不提交）。门控拒绝与自动过期均为静默取消：Rust 回发的 `cancelled` 回执不会触发任何可见气泡（不旁路免打扰或 `bubbleOn=false`）。

- 免打扰复用主动聊天 `proactivePlan(settings.proactiveLevel).quietHours`，`isWithinQuietHours` 支持跨午夜 `[start, end)`。
- 气泡文案：`commentProposalBubbleTitle(title)` → `评论《…》？` / `这条视频要评论吗？`；`commentProposalCancelledBubble(reason)` 对 declined/expired/page-changed/session-stopped/revoked/risk-control/bubble-off 等给出统一中文不发送说明。
- 门控计数状态在 `src/useVideoCommentIntegration.ts` 的 `videoProposalGateRef` 按 `sessionId`、自然日重置；同一 URL 同会话只弹一次。

## 4. 前端状态机（`src/videoCommentFlow.ts`）

`CommentProposalMachine` 单 pending 槽位、确定性、零副作用：

- `offer(proposal)`：校验 `proposalId/text`；重复 id → `already-decided`；已有未过期 pending → `queued-behind-pending`；旧 pending 已过期先按 `expired` 收尾；启动 `expiresAt` 计时器；**不调用 `submit`**。
- `approve(proposalId)`：唯一触发 `submit` 的入口，每个 `proposalId` 最多 1 次；`now >= expiresAt` 按 `expired` 释放、不提交；重复 approve 返回 `already-approved/already-decided`。
- `decline / expire / cancelActive / noteExternalDecision(false)`：只调用 `release`（`decide_video_comment({approve:false})`），绝不 submit；同一 id 只释放一次；重复返回 `already-decided`。
- `noteExternalDecision(proposalId, approve, accepted, reason?)`：PetBubble 直接调后端后回传结果，只同步状态，不重放 submit/release。
- `settle(proposalId, verified, reason?)`：`approved → submitted` 并记录 `verified`；只处理 approved/submitted，取消/过期记录不受影响。
- `stats()`：`{ submitCalls, releaseCalls, submits, releases }`，测试断言 approve 前 `submitCalls === 0`、approve 后恰为 1 与 release 去重。
- `dispose()`：清计时器与 pending，不提交。
- `buildVideoCommentBubbleActions(proposalId, previewOnly)`：真实提案返回两个按钮——`decline`（「不发了」，secondary，payload `approve:false`）与 `approve`（「发布」，primary，payload `approve:true`），`kind: "decide-video-comment"`；`previewOnly` 返回 `[]`。

## 5. 气泡与事件闭环

- `src/petBubbleQueue.ts`：`BubbleAction` 增加可选 `id/label/style`；`BubbleRequest/BubbleItem` 增加 `actions / sticky / expiresAt / onExpire / onDismiss`。
  - 提案入队显式传 `ttlMs: Math.max(1, expiresAt - now)`（60s 提案槽位不会被默认 6s 气泡时长截断）；队列在仅传 `expiresAt` 而未传 `ttlMs` 时也以剩余有效期为准，只有显式 `ttlMs` 与 `expiresAt` 同时存在时才取更早者；
  - `expiresAt` 截断 TTL（含 suspend 后按绝对过期时间计算剩余时长）；`pump` 发现 show 前已过期按 `ttl-expire` 记日志并回调 `onExpire`；
  - `sticky` 项不因暂停/打开面板被消费，也不会被后续高优先级抢占；
  - 原生关闭 / `bubbleOn=false` / 队列丢弃会回调 `onDismiss(trigger)`，App 映射 `native-close`（未到期→dismissed，已到期→expired）、`disabled|bubble-on-off → bubble-off`、`preempted` 等并释放 pending；
  - 新增 `dismissSilently(trigger)`：用于气泡按钮已完成决定后的静默收起，**不触发 onDismiss**，避免 native-close 抢在 approve 之前把提案误判为取消。
- `src/PetBubble.tsx`：只渲染 `kind === "decide-video-comment"` 的按钮（最多 2 个），点击时防重入 `invoke("decide_video_comment", { proposalId, approve })`，随后 `emit("maltese-video-comment-decision", { proposalId, approve, accepted, reason })`；**不在气泡窗口自行 hide**（由主窗口同步状态机后静默收起）。`BubblePayload` 新增 `actions / expiresAt`，`show_pet_bubble` 透传并在 `ttlMs`/`expiresAt` 中取更早到期者。
- `src/useVideoCommentIntegration.ts`（独立 hook，避免继续膨胀 `App.tsx`）：`src/App.tsx` 只调用该 hook 并把 `videoEmotionOverlay` 接入 `petState` 优先级（`petAction > videoEmotionOverlay > activityMood`）。hook 内：
  - `video-comment-proposal` → 门控 → `machine.offer` → 气泡入队（`sticky:true`、`expiresAt`、`actions`、`onExpire`、`onDismiss`），通过时同步 `showVideoEmotionOverlay(..., "proposal")`；
  - `maltese-video-comment-decision` → `machine.noteExternalDecision` → 证据 → 非 `(approve && accepted)` 清提案 overlay → 仅当用户主动点「不发了」且 Rust 接受时，用 `shouldShowCommentCancelledBubble` 检查 `bubbleOn`、插件启用与免打扰时段，允许才以 `force=false` 弹「好，这条不发了。」→ `bubbleQueue.dismissSilently("decision")`；`video-comment-bubble` 的 `cancelled` 回执只做状态收尾，不再弹任何气泡（门控拒绝/过期/关闭/切走/停止全部静默）；
  - `video-comment-bubble`（posted/failed/cancelled，带 `proposalId`）→ `machine.settle`；仅 `posted` 触发 `startPetInteraction("celebrate","happy")`；随后清视频/提案 overlay；
  - `settings.bubbleOn` 变 `false` → `machine.cancelActive("bubble-off")` 并清提案 overlay；
  - `video-content-mood-clear` → 清视频/提案 overlay 回待机。
- 证据（localStorage）：`maltese-last-comment-proposal`（最近决定）、`maltese-last-comment-proposal-log`（状态机日志）、`maltese-last-comment-bubble`（结果气泡含 `proposalId/reason`）、`maltese-last-emotion-overlay`（情绪 overlay 取证）。

## 6. 红线与降级

- `src-tauri/src/doubao_chat.rs` 的 `generate_video_comment` 保持 `source="video-comment"` + `force_strict=true`，本轮未改该文件；`decide_video_comment` 不接触 `generate_video_comment` / `doubao_chat` / 工具权限层。
- 视频评论情绪只用 Rust 上报的标题/描述/标签等信号推断，不把评论文本送入情绪匹配器。
- 无可用表情帧 / 低置信 / `neutral` / 非法 mood 一律不覆盖当前状态，回落默认待机 `idle` 轮播。

## 7. 验证与测试矩阵（S3）

环境：Node 26（`E:\node.js\node.exe` 原生 TS strip-types）；`npx tsc --noEmit` 使用仓库既有 TypeScript；Rust `cargo check --locked --offline --lib`，`CARGO_HOME=F:\temp\cargo-rc`、`CARGO_TARGET_DIR/ TEMP / TMP` 均在本任务独立目录 `F:\temp\maltese-dev-t62-20261222`（未删除 target）。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npx tsc --noEmit` | 通过（exit 0） |
| 新增 S3 单测 | `node --test tests/video-comment-proposal.test.mjs` | 24/24 通过（含 F1 60s TTL、F2 取消反馈门控） |
| 情绪内核回归 | `node --test tests/pet-emotion.test.mjs` | 15/15 通过 |
| 气泡队列回归 | `node --test tests/pet-bubble-queue.test.mjs` | 通过 |
| 评论策略回归 | `node --test tests/video-comment-policy.test.mjs` | 通过 |
| 视频类型回归 | `node --test tests/video-types.test.mjs` | 通过 |
| 全量 Node 回归 | 全部 `tests/*.test.mjs` | 744/744 通过（exit 0） |
| Rust 编译检查 | `cargo check --locked --offline --lib` | 通过（exit 0，0 error） |

定向单测覆盖（`tests/video-comment-proposal.test.mjs`）：

1. 门控：免打扰含跨午夜与边界；拒绝原因固定短路顺序；10 分钟/每日 10/会话 10/60s 常量。
2. overlay：显式 mood、neutral、非法 mood、无信号、关键词推断、不看评论正文、无帧回落 idle、4–8s clamp、`isVideoMoodOverlayActive` 窗口。
3. 状态机：offer 不提交；approve 恰好一次；取消/过期/`cancelActive`/外部决定只 release 不 submit；重复幂等；单 pending/重复 offer/过期后接新提案；`settle` 与 `dispose`。
4. 气泡队列：actions 透传、`expiresAt` 截断 TTL、仅传 `expiresAt=now+60s` 时不被默认 6s 截断且 60s 只触发一次 `onExpire`、sticky 不被抢占/暂停消费、`dismissSilently` 不触发 `onDismiss`、原生关闭/`bubbleOn=false` 触发 `onDismiss`。
5. F2 取消反馈：`shouldShowCommentCancelledBubble` 仅在用户主动取消 + 非免打扰 + `bubbleOn` + 插件启用时为真；门控拒绝、过期、切走、停止、撤销、`bubbleOn=false`、免打扰（含跨午夜）一律静默；hook 对 `cancelled` 回执不弹气泡，用户主动取消反馈使用 `force=false`。
6. 静态红线：`doubao_chat.rs` 仍 `video-comment` + `force_strict=true`；`decide_video_comment` 只接收 `proposal_id/approve`；`show_pet_bubble` 透传 `actions/expiresAt`；Rust 提案闸门与事件存在；`PetBubble` 不调用 `video_post_comment` 且点击后不自行 hide；`App` 优先级 `petAction > videoEmotionOverlay > activityMood`。