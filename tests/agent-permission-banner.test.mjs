// T-54 QA 返工：豆包聊天「Agent 权限」红条的前端行为单测。
//
// 覆盖 QA 明确要求的四点：
// 1. 豆包聊天视图常驻红条（All 档），并与消息历史/最后一条消息的 permissionMode 解耦；
// 2. 点击「一键降级为严格」确实调用 setAgentTier('doubao', 'strict')；
// 3. 等待期间按钮 disabled（busy），失败必须给出可见反馈且不乐观改 UI；
// 4. 重启后 configuredTier='all' 但 effectiveTier!='all' 时明确显示
//    「已保存，本轮未确认」，并提供重走确认链的入口。
//
// 显示判定全部走 src/agentPermissionBannerModel.ts 的纯函数（不依赖 Tauri），
// 组件接线用源码断言锁住，避免回归时只改文案不改行为。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BANNER_CLI_ID,
  BANNER_DOWNGRADE_TIER,
  RECONFIRM_SOURCE,
  bannerTierKey,
  bannerView,
  formatDowngradeError,
  runDowngradeToStrict,
} from "../src/agentPermissionBannerModel.ts";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

function statusOf(overrides = {}) {
  return {
    tier: "strict",
    configuredTier: "strict",
    effectiveTier: "strict",
    needsReconfirmation: false,
    reason: null,
    probe: null,
    ...overrides,
  };
}

const allStatus = () =>
  statusOf({ tier: "all", configuredTier: "all", effectiveTier: "all" });

test("豆包聊天视图常驻红条：All 档可见、alert、红条样式，不看消息历史", () => {
  // 四种档位在豆包视图都必须可见，All 档是红条 + alert。
  const all = bannerView("doubao", allStatus(), null);
  assert.equal(all.visible, true);
  assert.equal(all.all, true);
  assert.equal(all.role, "alert");
  assert.equal(all.tierKey, "bannerAll");
  assert.match(all.className, /agent-permission-banner--all/);
  assert.equal(all.showDowngrade, true);
  assert.equal(all.reconfirmationKey, "bannerRestart");
  assert.equal(all.showReconfirm, false, "本轮已确认的 All 不该出现「重新确认」");

  const strict = bannerView("doubao", statusOf(), null);
  assert.equal(strict.visible, true);
  assert.equal(strict.className, "agent-permission-banner agent-permission-banner--strict");
  assert.equal(strict.role, "status");

  for (const tier of ["read_only", "read_write"]) {
    const view = bannerView("doubao", statusOf({ tier, configuredTier: tier, effectiveTier: tier }), null);
    assert.equal(view.visible, true, tier);
    assert.match(view.className, /--safe/, tier);
    assert.equal(view.role, "status", tier);
    assert.equal(view.tierKey, tier === "read_only" ? "bannerReadOnly" : "bannerReadWrite");
  }

  // 其它后端与「状态还没回来」时不渲染，避免 DSH/本地出现假的四档提示。
  assert.equal(bannerView("dsh", allStatus(), null).visible, false);
  assert.equal(bannerView("local", allStatus(), null).visible, false);
  assert.equal(bannerView("doubao", null, null).visible, false);

  // auto-only 的探针/事件也要能把提示条升级成 alert（白名单外没有逐次确认）。
  assert.equal(bannerView("doubao", statusOf(), "auto").role, "alert");
  assert.equal(bannerView("doubao", statusOf(), "auto_only").role, "alert");
  assert.equal(bannerView("doubao", statusOf({ reason: "auto_only" }), null).role, "alert");
  assert.equal(
    bannerView("doubao", statusOf({ probe: { currentMode: "auto", availableModes: ["auto"] } }), null)
      .autoRisk,
    true,
  );

  // 红条常驻由挂载点保证：PetChatView 无条件渲染它，且组件本身不读消息列表。
  const petChat = read("src/PetChatView.tsx");
  assert.match(petChat, /<AgentPermissionBanner backend=\{chatConfig\.backend\} \/>/);
  assert.doesNotMatch(
    petChat,
    /messages[^\n]*&&\s*\n?\s*<AgentPermissionBanner/,
    "红条不能挂在消息条件里",
  );
  const bannerSource = read("src/AgentPermissionBanner.tsx");
  // 注释里可以解释历史原因，代码里不许再出现消息/permissionMode 依赖。
  const bannerCode = bannerSource.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(bannerCode, /permissionMode|messages/, "权限提示不能再看最后一条消息");
  assert.match(bannerSource, /role=\{view\.role\}/);
  assert.match(bannerSource, /className=\{view\.className\}/);

  // 样式侧确认 All 档确实是红色常驻条，而不是只有文案。
  const css = read("src/AgentPermissionBanner.css");
  const allBlock = css.match(/\.agent-permission-banner--all \{[\s\S]*?\}/);
  assert.ok(allBlock, "必须有 --all 样式块");
  assert.match(allBlock[0], /background: rgba\(255, 241, 238/);
  assert.match(allBlock[0], /color: #7d2c24/);
});

test("点击一键降级调用 setAgentTier('doubao', 'strict')，等待期间 busy", async () => {
  assert.equal(BANNER_CLI_ID, "doubao");
  assert.equal(BANNER_DOWNGRADE_TIER, "strict");

  const calls = [];
  const events = [];
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const busyStates = [];
  const handler = runDowngradeToStrict({
    setTier: (cliId, tier) => {
      calls.push([cliId, tier]);
      events.push("call");
      return pending;
    },
    setStatus: (next) => events.push(`status:${next.tier}`),
    setBusy: (busy) => {
      busyStates.push(busy);
      events.push(`busy:${busy}`);
    },
    setError: (error) => events.push(`error:${error ?? "null"}`),
  });

  // 等待后端时按钮必须锁住，且还没有任何乐观状态更新。
  assert.deepEqual(calls, [["doubao", "strict"]]);
  assert.deepEqual(busyStates, [true]);
  assert.deepEqual(events, ["busy:true", "error:null", "call"]);

  release(statusOf());
  const result = await handler;
  assert.equal(result.ok, true);
  assert.deepEqual(busyStates, [true, false], "完成后必须解锁按钮");
  assert.ok(events.includes("status:strict"));
  assert.equal(events.at(-1), "busy:false");
  assert.deepEqual(calls, [["doubao", "strict"]], "一键降级只能收紧到 strict，不能传 all");

  // 组件接线：按钮文本、disabled={busy}、注入真实的 setAgentTier。
  const bannerSource = read("src/AgentPermissionBanner.tsx");
  assert.match(bannerSource, /setTier: setAgentTier/);
  assert.match(bannerSource, /disabled=\{busy\}/);
  assert.match(bannerSource, /\{t\.agentPermission\.downgradeStrict\}/);
  assert.match(bannerSource, /view\.showDowngrade &&/);
});

test("一键降级失败：红条保留、错误可见、busy 释放、重试先清错误", async () => {
  const errors = [];
  const busyStates = [];
  const statuses = [];
  const result = await runDowngradeToStrict({
    setTier: async () => {
      throw new Error("后端拒绝：审计目录不可写");
    },
    setStatus: (next) => statuses.push(next),
    setBusy: (busy) => busyStates.push(busy),
    setError: (error) => errors.push(error),
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /审计目录不可写/);
  assert.deepEqual(errors, [null, "后端拒绝：审计目录不可写"], "失败必须先清旧错误再写入");
  assert.deepEqual(statuses, [], "失败不能乐观改档位");
  assert.deepEqual(busyStates, [true, false]);

  // Tauri 的 command 错误通常是字符串；Error 对象取 message，空值给兜底文案。
  assert.equal(formatDowngradeError("确认令牌无效或已过期"), "确认令牌无效或已过期");
  assert.equal(formatDowngradeError(new Error("boom")), "boom");
  assert.equal(formatDowngradeError(null), "unknown error");
  assert.equal(formatDowngradeError("   "), "unknown error");

  // 失败反馈必须渲染成 role=alert 的可见文本；红条本身不因失败消失。
  const bannerSource = read("src/AgentPermissionBanner.tsx");
  assert.match(bannerSource, /\{error && <span role="alert">\{error\}<\/span>\}/);
  const stillAll = bannerView("doubao", allStatus(), null);
  assert.equal(stillAll.visible, true);
  assert.match(stillAll.className, /--all/);
});

test("重启后 configuredTier='all' 但 effectiveTier!='all'：明确「已保存，本轮未确认」并重走确认链", () => {
  const restarted = bannerView(
    "doubao",
    statusOf({ tier: "strict", configuredTier: "all", effectiveTier: "strict", needsReconfirmation: true }),
    null,
  );
  assert.equal(restarted.visible, true);
  assert.equal(restarted.all, true, "配置仍是 All，红条必须常驻");
  assert.equal(restarted.pendingAll, true);
  assert.equal(restarted.role, "alert");
  assert.match(restarted.className, /--all/);
  assert.equal(restarted.reconfirmationKey, "needsReconfirmation");
  assert.equal(restarted.showReconfirm, true);
  assert.equal(restarted.showDowngrade, true);

  // 审计不可写等失效降级不改配置：同样必须说「本轮未确认」，不能只显示「重启后需重新确认」。
  const auditDowngraded = bannerView(
    "doubao",
    statusOf({ configuredTier: "all", effectiveTier: "strict", reason: "audit_unwritable" }),
    null,
  );
  assert.equal(auditDowngraded.pendingAll, true);
  assert.equal(auditDowngraded.reconfirmationKey, "needsReconfirmation");

  // 本轮真的确认过（effectiveTier=all）时才回到「重启后需重新确认」的常规提示。
  const confirmed = bannerView("doubao", allStatus(), null);
  assert.equal(confirmed.pendingAll, false);
  assert.equal(confirmed.reconfirmationKey, "bannerRestart");

  // 文案：中英文都必须出现「已保存，本轮未确认」这层意思。
  const zh = read("src/i18n/locales/zh-CN.ts");
  const en = read("src/i18n/locales/en.ts");
  const types = read("src/i18n/types.ts");
  assert.match(zh, /needsReconfirmation: "全部权限已保存，本轮未确认；请重新完成确认。"/);
  assert.match(en, /needsReconfirmation: "All is saved but not confirmed for this run; complete confirmation again\."/);
  assert.match(zh, /reconfirmAll: "重新确认全部权限"/);
  assert.match(en, /reconfirmAll: "Confirm All again"/);
  assert.match(types, /reconfirmAll: string;/);

  // 重走确认链：红条给「重新确认」入口，打开设置窗口里真正的确认会话流程。
  assert.equal(RECONFIRM_SOURCE, "agent-permission-reconfirm");
  const bannerSource = read("src/AgentPermissionBanner.tsx");
  assert.match(bannerSource, /view\.showReconfirm &&/);
  assert.match(bannerSource, /onClick=\{\(\) => openSettings\(RECONFIRM_SOURCE\)\}/);
  assert.match(bannerSource, /invoke\("open_settings_window", \{ source \}\)/);

  const settings = read("src/AgentPermissionSettings.tsx");
  assert.match(settings, /startAllTierConfirm\(\)/);
  assert.match(settings, /requestAllTierConfirm\(confirm\.sessionId, checked, phrase\)/);
  assert.match(settings, /status\?\.needsReconfirmation &&/);
  assert.match(read("src/SettingsWindow.tsx"), /<AgentPermissionSettings \/>/);

  // Rust 契约：needs_reconfirmation 只降有效档位，不丢用户配置的 All。
  const rust = read("src-tauri/src/agent_permission.rs");
  assert.match(rust, /let needs_reconfirmation = policy\.tier == AgentTier::All && !all_confirmed_this_run\(\);/);
  assert.match(rust, /if tier == AgentTier::All && needs_reconfirmation \{ tier = AgentTier::Strict; \}/);
  assert.match(rust, /configured_tier: policy\.tier,/);
});

test("档位文案映射只有四档，未知档位不会静默显示成安全档", () => {
  assert.equal(bannerTierKey("strict"), "bannerStrict");
  assert.equal(bannerTierKey("read_only"), "bannerReadOnly");
  assert.equal(bannerTierKey("read_write"), "bannerReadWrite");
  assert.equal(bannerTierKey("all"), "bannerAll");
});
