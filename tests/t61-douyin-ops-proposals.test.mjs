// T-61（2.1.1 精简 MVP）：抖音 AI 只读指令 + 回复提案确认状态机 + 旧自证写命令封禁。
// 以静态契约断言为主，纯展示逻辑用 TypeScript 转译后直接跑。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const openCliRs = read("src-tauri/src/douyin_open_cli.rs");
const openCliCommandsRs = read("src-tauri/src/douyin_open_cli_commands.rs");
const opsCommandsRs = read("src-tauri/src/douyin_ops_commands.rs");
const opsProposalsRs = read("src-tauri/src/douyin_ops_proposals.rs");
const libRs = read("src-tauri/src/lib.rs");
const petSkillsTs = read("src/petSkills.ts");
const petChatTsx = read("src/PetChat.tsx");
const douyinSkillTs = read("src/douyinAiSkill.ts");
const douyinApiTs = read("src/plugins/douyin/douyinApi.ts");
const commentsDialogTsx = read("src/plugins/douyin/DouyinCommentsDialog.tsx");
const proposalsTsx = read("src/plugins/douyin/DouyinReplyProposals.tsx");
const pluginTsx = read("src/plugins/douyin/DouyinOpenCliPlugin.tsx");
const settingsTsx = read("src/plugins/douyin/DouyinPluginSettings.tsx");
const pluginCss = read("src/plugins/douyin/DouyinOpenCliPlugin.css");
const proposalStateTs = read("src/plugins/douyin/proposalState.ts");

test("Rust：--yes 只在唯一写点 execute_comment_reply 拼接，AI/回读路径不 spawn 写命令", () => {
  const yesMatches = [...openCliRs.matchAll(/"--yes"/g)];
  assert.equal(yesMatches.length, 1, "--yes 只能出现一次");
  const execStart = openCliRs.indexOf("pub fn execute_comment_reply(");
  assert.ok(execStart > 0, "缺少 execute_comment_reply");
  const execEnd = openCliRs.indexOf("\n}\n", execStart);
  const execBody = openCliRs.slice(execStart, execEnd);
  assert.match(execBody, /"--yes"/, "--yes 必须位于 execute_comment_reply 内部");
  assert.equal(opsCommandsRs.includes('"--yes"'), false, "ops 编排层不得自行拼 --yes");
  assert.equal(opsCommandsRs.includes("run_cli_raw"), false, "ops 编排层不得直接调用 CLI 进程");
  assert.equal(opsCommandsRs.includes("std::process::Command"), false);
});

test("Rust：旧 douyin_cli_comment_reply 自证入口锁定为 LEGACY_WRITE_DISABLED 且不触达 CLI", () => {
  const start = openCliCommandsRs.indexOf("pub async fn douyin_cli_comment_reply(");
  assert.ok(start > 0, "旧命令仍应保留注册并明确报错");
  const next = openCliCommandsRs.indexOf("#[tauri::command]", start + 10);
  const body = openCliCommandsRs.slice(start, next === -1 ? undefined : next);
  assert.match(body, /Err\(DouyinError::with_detail\(/);
  assert.match(body, /"LEGACY_WRITE_DISABLED"/);
  assert.match(body, /confirmed/);
  assert.match(body, /未发送任何内容/);
  assert.match(body, /comment 命令/);
  assert.match(body, /回读/);
  for (const forbidden of ["execute_comment_reply", "cli_exe(", "in_background(", "run_cli"]) {
    assert.equal(body.includes(forbidden), false, `旧命令体内不得出现 ${forbidden}`);
  }
  // 唯一的 comment_reply 函数已删除，只留下带 --yes 的 execute_comment_reply。
  assert.equal(openCliRs.includes("pub fn comment_reply("), false);
  assert.match(libRs, /douyin_open_cli_commands::douyin_cli_comment_reply/);
});

test("Rust：T-61 新命令全部注册，协议常量与关键错误码存在", () => {
  for (const command of [
    "douyin_ops_ai_command",
    "douyin_ops_capabilities",
    "douyin_ops_propose_reply",
    "douyin_ops_list_proposals",
    "douyin_ops_get_proposal",
    "douyin_ops_confirm_proposal",
    "douyin_ops_submit_proposal",
    "douyin_ops_readback_proposal",
    "douyin_ops_cancel_proposal",
  ]) {
    assert.ok(libRs.includes(`douyin_ops_commands::${command}`), `lib.rs 未注册 ${command}`);
  }
  assert.match(opsProposalsRs, /"maltese\.douyin-ops\/1"/);
  assert.match(opsProposalsRs, /PROPOSAL_NOT_FOUND/);
  assert.match(opsCommandsRs, /ACTION_NOT_ALLOWED/);
  assert.match(opsCommandsRs, /NON_INTERACTIVE_STRICT/);
  assert.match(opsCommandsRs, /UNSUPPORTED_PROTOCOL/);
  assert.match(opsCommandsRs, /CLI_COMMENT_UNSUPPORTED/);
  assert.match(opsCommandsRs, /douyin-ops-audit\.jsonl/);
  assert.match(opsCommandsRs, /hash_account_id/);
  // 窗口边界：AI 入口只允许 main/pinned；确认/提交允许 main/plugin/pinned。
  assert.match(opsCommandsRs, /matches!\(label, "main" \| "pinned"\)/);
  assert.match(opsCommandsRs, /matches!\(label, "main" \| "plugin" \| "pinned"\)/);
});

test("QA 回归：F1 不确定写结果进入 submit_unknown；F2/F3 审计与原始错误码；F4 确认文案", () => {
  // F1：结构化超时/取消/网络/未知码归为 uncertain（→ submit_unknown），只有明确业务拒绝才 definite。
  assert.match(openCliRs, /fn is_uncertain_write_error_code\(raw_code: &str\) -> bool/);
  assert.match(openCliRs, /fn interpret_comment_reply_value/);
  assert.match(openCliRs, /if is_uncertain_write_error_code\(&raw_code\)/);
  assert.match(openCliRs, /WRITE_OUTCOME_UNKNOWN/);
  assert.match(openCliRs, /提交结果未知（超时或响应异常）；请先到抖音确认，不要重复发送。/);
  assert.match(openCliRs, /AUTH_REQUIRED/);
  assert.match(openCliRs, /RATE_LIMITED/);
  assert.match(openCliRs, /RISK_CONTROL/);
  assert.match(openCliRs, /with_raw_code/);
  assert.match(openCliRs, /with_log_id/);
  assert.match(openCliRs, /interpret_comment_reply_value\(&value\)/);
  // F3：failed 终态保留原始错误码与 LogID。
  assert.match(opsCommandsRs, /\.raw_code\s*\n?\s*\.clone\(\)/);
  assert.match(opsCommandsRs, /log_id: failure\.error\.log_id\.clone\(\)/);
  // F2：审计字段 sendAttempted 与拒绝事件。
  assert.match(opsCommandsRs, /pub send_attempted: bool/);
  assert.match(opsCommandsRs, /send_attempted: submission\.map\(\|item\| item\.send_attempted\)/);
  assert.match(opsCommandsRs, /fn rejection_entry_for_proposal/);
  assert.match(opsCommandsRs, /fn write_rejection_audit/);
  assert.match(opsCommandsRs, /if !window_can_ai\(&label\) \{[\s\S]*?write_rejection_audit/);
  for (const action of ["reply.confirm", "reply.cancel", "reply.submit", "reply.readback"]) {
    const matches = opsCommandsRs.split(`"${action}"`).length - 1;
    assert.ok(matches >= 2, `${action} 应同时出现在成功与拒绝审计路径`);
  }
  // 拒绝审计填充真实前态与脱敏元数据，且不把状态写死为 proposed。
  assert.match(opsCommandsRs, /entry\.state_from = state_from\.map\(str::to_string\)/);
  assert.equal(opsCommandsRs.includes('"reply.confirm", Some("proposed")'), false);
  // F4：CONFIRMATION_REQUIRED 只拒绝、未取消，文案不能写「已取消」。
  assert.match(douyinApiTs, /case "CONFIRMATION_REQUIRED":\s*\n\s*return "这次提交还没有经过确认，已拒绝、未发送。";/);
  assert.equal(douyinApiTs.includes("这次写操作还没有确认，已取消。"), false);
});

test("AI 技能只注册只读/提案动作，绝不暴露 confirm/submit/publish", () => {
  const block = petSkillsTs.slice(petSkillsTs.indexOf("export const SKILLS"), petSkillsTs.indexOf("];", petSkillsTs.indexOf("export const SKILLS")));
  const douyinActions = [...block.matchAll(/action:\s*"([^"]+)"/g)]
    .map((match) => match[1])
    .filter((action) => action.includes("douyin"));
  assert.deepEqual(douyinActions, ["douyin_ops_read", "douyin_reply_propose"]);
  for (const forbidden of ["reply.confirm", "reply.submit", "comment.create", "video.publish", "confirm_proposal", "submit_proposal"]) {
    assert.equal(petSkillsTs.includes(forbidden), false, `petSkills 不应包含 ${forbidden}`);
    assert.equal(douyinSkillTs.includes(forbidden), false, `douyinAiSkill 不应包含 ${forbidden}`);
  }
  assert.match(petSkillsTs, /maltese-skills-migrated-20261222-douyin-ops/);
  assert.match(petSkillsTs, /绝不能对主人说已经发送/);
  assert.match(petSkillsTs, /runDouyinSkill\(action, args, ingress\)/);
});

test("抖音 AI 入口固定协议信封与白名单字段，不携带写开关", () => {
  assert.match(douyinSkillTs, /invoke<DouyinAiCommandResult>\("douyin_ops_ai_command", \{ payload \}\)/);
  assert.match(douyinSkillTs, /protocol: "maltese\.douyin-ops\/1"/);
  assert.match(douyinSkillTs, /source: "pet-chat"/);
  assert.match(douyinSkillTs, /requestId: ingress\?\.source === "pet-chat" \? ingress\.requestId : ""/);
  assert.equal(/confirmed\s*:/.test(douyinSkillTs), false, "AI 信封不得携带 confirmed 字段");
  assert.equal(/autoSubmit\s*:/.test(douyinSkillTs), false, "AI 信封不得携带 autoSubmit 字段");
  assert.equal(/publish\s*:/.test(douyinSkillTs), false);
  // 只允许三种只读/提案 action。
  const actions = [...douyinSkillTs.matchAll(/action:\s*"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(actions)].sort(), ["comments.list", "reply.propose", "videos.list"]);
  // 提案技能结果必须提示未直接发送、去面板确认。
  assert.match(douyinSkillTs, /我没有直接发送/);
  assert.match(douyinSkillTs, /抖音运营/);
});

test("PetChat 生成 pet-chat requestId 并透传给 runSkill；技能提示覆盖抖音", () => {
  assert.match(petChatTsx, /source:\s*"pet-chat"/);
  assert.match(petChatTsx, /requestId:\s*`chat-\$\{Date\.now\(\)\}-\$\{Math\.random\(\)\.toString\(36\)\.slice\(2,\s*10\)\}`/);
  assert.match(petChatTsx, /runSkill\(call\.action, call\.args, skillIngress\)/);
  assert.match(petChatTsx, /\|抖音\|作品\|评论\|回复\//);
});

test("前端无旧自证写路径：评论区只生成提案，确认/发送只由确认卡按钮触发", () => {
  assert.equal(douyinApiTs.includes('invoke("douyin_cli_comment_reply"'), false);
  assert.equal(douyinApiTs.includes("replyComment"), false);
  assert.match(douyinApiTs, /proposeReply:/);
  assert.match(douyinApiTs, /confirmProposal:/);
  assert.match(douyinApiTs, /submitProposal:/);
  assert.match(douyinApiTs, /LEGACY_WRITE_DISABLED/);

  assert.equal(/douyinApi\.replyComment\s*\(/.test(commentsDialogTsx), false);
  assert.equal(commentsDialogTsx.includes("confirmed"), false);
  assert.match(commentsDialogTsx, /douyinApi\.proposeReply\(video\.id, replyTarget\.cid, text\)/);
  assert.match(commentsDialogTsx, /生成回复提案/);
  assert.match(commentsDialogTsx, /if \(onProposed\) onProposed\(proposal\)/);
  assert.equal(/submitProposal|confirmProposal|reply\.submit|reply\.confirm/.test(commentsDialogTsx), false);

  // 确认卡里 submitProposal 只在显式按钮处理函数中调用，不在 useEffect 里自动触发。
  const effects = [...proposalsTsx.matchAll(/useEffect\(\(\) => \{[\s\S]*?\n  \}, \[/g)].map((match) => match[0]);
  for (const effect of effects) {
    assert.equal(effect.includes("submitProposal"), false, "useEffect 不得自动提交");
    assert.equal(effect.includes("confirmProposal"), false, "useEffect 不得自动确认");
  }
  assert.match(proposalsTsx, /await douyinApi\.confirmProposal\(active\.id, active\.snapshotDigest\)/);
  assert.match(proposalsTsx, /await douyinApi\.submitProposal\(confirmed\.id\)/);
  assert.match(proposalsTsx, /我已核对发送账号、目标评论和回复全文/);
  assert.match(proposalsTsx, /确认并发送/);
  assert.match(proposalsTsx, /onClick=\{\(\) => void confirmAndSubmit\(\)\}/);
  assert.equal(/onClick=\{confirmAndSubmit\}/.test(proposalsTsx), false);
});

test("插件面板接入提案区，保留内部设置与 card hover 可达性规范", () => {
  assert.match(pluginTsx, /import \{ DouyinReplyProposals \} from "\.\/DouyinReplyProposals"/);
  assert.match(pluginTsx, /<DouyinReplyProposals/);
  assert.match(pluginTsx, /focusProposalId=\{focusProposalId\}/);
  assert.match(pluginTsx, /onProposed=\{\(proposal\) => \{/);
  // 既有插件设置请求、自动刷新可见性、作品读取契约不变。
  assert.match(pluginTsx, /usePluginSettingsRequest\(DOUYIN_OPEN_CLI_PLUGIN_ID\)/);
  assert.match(pluginTsx, /douyinApi\.videos\(videoLimitRef\.current\)/);
  assert.match(pluginTsx, /document\.hidden/);
  assert.match(settingsTsx, /data-plugin-settings=\{DOUYIN_OPEN_CLI_PLUGIN_ID\}/);
  assert.match(settingsTsx, /videoLimit/);
  assert.match(settingsTsx, /autoRefreshMinutes/);
  // card hover 规范：hover/focus-within/focus-visible 等效、触屏与 reduced-motion 兜底、
  // 操作按钮始终可见（不能靠 opacity: 0 / pointer-events: none 才露出来）。
  assert.match(pluginCss, /\.douyin-proposal-card:hover,\s*\.douyin-proposal-card:focus-within/);
  assert.match(pluginCss, /\.douyin-proposal-card:focus-visible/);
  assert.match(pluginCss, /\.douyin-proposal-card:focus-within:focus-visible/);
  assert.match(pluginCss, /\.douyin-settings:hover,\s*\.douyin-settings:focus-within/);
  assert.match(pluginCss, /\.douyin-settings:focus-visible/);
  assert.match(pluginCss, /@media \(hover: none\), \(pointer: coarse\)/);
  assert.match(pluginCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.ok(pluginCss.includes(".douyin-proposal-card__actions"), "提案卡操作区必须有样式");
  const proposalCardCss = pluginCss.slice(pluginCss.indexOf(".douyin-proposal-card {"), pluginCss.indexOf(".douyin-proposal-card__head"));
  assert.equal(proposalCardCss.includes("opacity: 0"), false);
  assert.equal(proposalCardCss.includes("pointer-events: none"), false);
  // 确认卡不暴露 account_open_id 字段，只展示昵称。
  assert.match(proposalsTsx, /\{active\.accountNickname\}/);
  assert.equal(proposalsTsx.includes("accountOpenId"), false);
  assert.equal(proposalsTsx.includes("account_open_id"), false);
});

test("proposalState 纯逻辑：状态标签、按钮门禁、必选结果文案与回读提示", () => {
  const js = ts.transpileModule(proposalStateTs, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function("exports", "module", js)(module.exports, module);
  const state = module.exports;

  assert.equal(state.proposalStateLabel("proposed"), "待确认");
  assert.equal(state.proposalStateLabel("confirmed"), "已确认 · 待发送");
  assert.equal(state.proposalStateLabel("submitted_verified"), "已提交 · 已回读");
  assert.equal(state.proposalStateLabel("submitted_unverified"), "已提交 · 未回读确认");
  assert.equal(state.proposalStateLabel("submit_unknown"), "提交结果未知");
  assert.equal(state.proposalStateLabel("blocked"), "已拦截 · 未发送");

  assert.equal(state.canCancelProposal("proposed"), true);
  assert.equal(state.canCancelProposal("confirmed"), true);
  for (const terminal of ["submitting", "submitted_verified", "submitted_unverified", "submit_unknown", "failed", "blocked", "cancelled", "expired"]) {
    assert.equal(state.canCancelProposal(terminal), false, `${terminal} 不能取消`);
    assert.equal(state.canSubmitConfirmedProposal(terminal), false, `${terminal} 不能再次提交`);
  }
  assert.equal(state.canSubmitConfirmedProposal("confirmed"), true);
  assert.equal(state.canReadbackProposal("submitted_verified"), true);
  assert.equal(state.canReadbackProposal("submitted_unverified"), true);
  assert.equal(state.canReadbackProposal("submit_unknown"), true);
  assert.equal(state.canReadbackProposal("confirmed"), false);
  assert.equal(state.canReadbackProposal("failed"), false);

  // 确认按钮必须：待确认 + 已勾选 + 非忙碌 + 能力允许。
  assert.equal(state.canConfirmProposal("proposed", true, false, true), true);
  assert.equal(state.canConfirmProposal("proposed", true, false, null), true);
  assert.equal(state.canConfirmProposal("proposed", false, false, true), false);
  assert.equal(state.canConfirmProposal("proposed", true, true, true), false);
  assert.equal(state.canConfirmProposal("proposed", true, false, false), false);
  assert.equal(state.canConfirmProposal("confirmed", true, false, true), false);
  assert.equal(state.needsConfirmCheckbox("proposed"), true);
  assert.equal(state.needsConfirmCheckbox("confirmed"), false);

  assert.match(state.proposalResultMessage("submitted_verified", null, null), /已在评论区回读到/);
  assert.match(state.proposalResultMessage("submitted_unverified", null, null), /切勿重复发送/);
  assert.match(state.proposalResultMessage("submit_unknown", null, null), /不要重复发送/);
  assert.match(state.proposalResultMessage("failed", { errorMessage: "风控拒绝" }, null), /^未发送成功：风控拒绝/);
  assert.match(state.proposalResultMessage("blocked", { errorCode: "ACCOUNT_CHANGED", errorMessage: "x" }, null), /账号已变化/);
  assert.match(state.proposalResultMessage("blocked", { errorCode: "TARGET_CHANGED", errorMessage: "x" }, null), /目标评论已变化/);
  assert.match(state.proposalResultMessage("proposed", null, null), /确认前不会发送/);
  assert.match(state.proposalResultMessage("cancelled", null, null), /不会发送/);

  assert.equal(state.formatRemainingSeconds(1000, 999_000), "剩 0:01");
  assert.equal(state.formatRemainingSeconds(1000, 1000_000), "已过期");
  assert.match(state.describeProposalBlock("CLI_COMMENT_UNSUPPORTED", null), /comment 命令/);
  assert.match(state.describeProposalBlock("CLI_COMMENT_UNSUPPORTED", null), /兼容版本/);
  assert.equal(state.isProposalPending("proposed"), true);
  assert.equal(state.isProposalPending("submitted_verified"), false);
  assert.equal(state.isProposalSubmitted("submitted_verified"), true);
  assert.equal(state.isProposalSubmitted("proposed"), false);
});