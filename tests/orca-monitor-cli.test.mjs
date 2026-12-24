import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import {
  approvalHeadline,
  approvalsUnavailable,
  availableUsageProviders,
  bucketLabel,
  createMissingCliSnapshot,
  describeHealth,
  fetchOrcaSnapshot,
  findTerminalForAgent,
  formatRateReset,
  formatWindow,
  formatWindowMinutes,
  isFolderWorkspace,
  normalizeSnapshot,
  orcaActivateWorktree,
  orcaOpenWorktree,
  orcaOpen,
  orcaSwitchTerminal,
  runningHeadline,
  sortBucketsForDisplay,
  usageHeadline,
} from "../src/plugins/orca-monitor/orcaClient.ts";

// e085352 的实际父提交 0dd418d 中 App.tsx 为 8448 行（按本测试 lineCount 口径）；
// 用显式预算锁住，避免测试依赖会随合入方式变化的历史 commit hash。
const APP_TSX_LINE_BUDGET = 8448;

function lineCount(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  return normalized.endsWith("\n") ? lines.length - 1 : lines.length;
}

function loadTsModule(relativePath, requires) {
  const source = ts.transpileModule(
    readFileSync(new URL(relativePath, import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  runInNewContext(source, {
    exports,
    require: (name) => {
      if (requires[name]) return requires[name];
      throw new Error(`unexpected require: ${name}`);
    },
    console,
    Date,
    Number,
    Math,
  });
  return exports;
}

const hookModule = loadTsModule("../src/plugins/orca-monitor/useOrcaSnapshot.ts", {
  react: {
    useCallback: (fn) => fn,
    useEffect: () => undefined,
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => undefined],
  },
  "./orcaClient": {
    fetchOrcaSnapshot: async () => createMissingCliSnapshot(),
    POLL_INTERVAL_MS: 60_000,
  },
});

const rawHealthySnapshot = {
  health: {
    status: "ok",
    message: "Orca 运行正常",
    appRunning: true,
    runtimeState: "ready",
    reachable: true,
    connectionState: "connected",
    graphState: "ready",
    appVersion: "1.4.288",
    cliPath: "C:/orca.exe",
  },
  approvals: {
    items: [
      {
        uid: "uid-1",
        number: 7,
        botName: "maltese-dev",
        title: "确认发布",
        description: "等待老板确认",
        waitText: "3 分钟",
        updatedAt: 100,
      },
    ],
    scannedBots: 25,
    failedBots: 0,
    message: null,
  },
  running: {
    agents: [
      {
        orcaSessionId: "s-1",
        agent: "codex",
        state: "working",
        worktreeId: "folder:abc",
        worktreeName: "Maltese",
        branch: "release",
        workspace: "E:/Maltese",
        title: "T-15 开发",
        updatedAt: 200,
        terminals: [
          { handle: "term_1", title: "主终端", connected: true, writable: true, worktreeId: "folder:abc" },
        ],
      },
    ],
    truncated: false,
    message: null,
  },
  usage: {
    providers: [
      {
        provider: "codex",
        status: "ok",
        planType: "plus",
        session: { usedPercent: 73.2, windowMinutes: 300, resetsAt: 1, resetDescription: "13:06" },
        weekly: null,
        monthly: null,
      },
      { provider: "claude", status: "unavailable", error: "未登录" },
    ],
    allUnavailable: false,
    message: null,
  },
  fetchedAt: 1_000,
  errors: [],
};

test("normalizeSnapshot keeps camelCase fields and defensive defaults", () => {
  const snapshot = normalizeSnapshot(rawHealthySnapshot);
  assert.equal(snapshot.health.status, "ok");
  assert.equal(snapshot.health.appVersion, "1.4.288");
  assert.equal(snapshot.approvals.items[0].botName, "maltese-dev");
  assert.equal(snapshot.approvals.scannedBots, 25);
  assert.equal(snapshot.running.agents[0].terminals[0].handle, "term_1");
  assert.equal(snapshot.usage.providers[0].session.usedPercent, 73.2);
  assert.equal(snapshot.fetchedAt, 1_000);

  const empty = normalizeSnapshot({});
  assert.equal(empty.health.status, "error");
  assert.deepEqual(empty.approvals.items, []);
  assert.deepEqual(empty.running.agents, []);
  assert.deepEqual(empty.usage.providers, []);
  assert.equal(empty.errors.length, 0);
});

test("empty states cover missing CLI, no approvals, no agents and unavailable quota", () => {
  const missing = createMissingCliSnapshot("未检测到 Orca CLI", 42);
  assert.equal(missing.health.status, "cli_missing");
  assert.equal(missing.approvals.items.length, 0);
  assert.equal(missing.running.agents.length, 0);
  assert.equal(missing.usage.allUnavailable, true);
  assert.equal(missing.usage.message, "未登录/额度不可用");
  assert.equal(approvalHeadline(missing.approvals), "未检测到 Orca CLI");
  assert.equal(runningHeadline(missing.running), "未检测到 Orca CLI");
  assert.equal(usageHeadline(missing.usage), "未登录/额度不可用");

  const emptyApprovals = { items: [], scannedBots: 3, failedBots: 0, message: null };
  assert.equal(approvalHeadline(emptyApprovals), "暂无待审批");
  assert.equal(approvalsUnavailable(emptyApprovals), false);

  const emptyRunning = { agents: [], truncated: false, message: null };
  assert.equal(runningHeadline(emptyRunning), "暂无运行中的 Agent");
});

test("health descriptions provide action for CLI missing and Orca not running", () => {
  const missing = describeHealth(createMissingCliSnapshot().health);
  assert.equal(missing.tone, "error");
  assert.equal(missing.title, "未检测到 Orca CLI");
  assert.equal(missing.action, "retry");

  const notRunning = describeHealth({
    status: "not_running",
    message: "Orca 未运行",
    appRunning: false,
    runtimeState: null,
    reachable: false,
    connectionState: null,
    graphState: null,
    appVersion: null,
    cliPath: null,
  });
  assert.equal(notRunning.tone, "warn");
  assert.equal(notRunning.action, "open");
});

test("partial bot failure never collapses to zero approvals", () => {
  const failing = {
    items: [{ uid: "u1", botName: "a", title: "A" }],
    scannedBots: 3,
    failedBots: 1,
    message: "部分 bot 不可达 1/3",
  };
  assert.equal(approvalsUnavailable(failing), true);
  assert.equal(approvalHeadline(failing), "部分 bot 不可达 1/3");

  const unknown = {
    items: [],
    scannedBots: 0,
    failedBots: 0,
    message: "无法读取 bot 清单，待审批数量未知",
  };
  assert.equal(approvalsUnavailable(unknown), true);
  assert.equal(approvalHeadline(unknown), "无法读取 bot 清单，待审批数量未知");
});

test("usage headline never fabricates token counts", () => {
  assert.equal(
    usageHeadline({ providers: [], allUnavailable: true, message: "额度读取失败" }),
    "额度读取失败",
  );
  assert.equal(
    usageHeadline({ providers: [], allUnavailable: true, message: null }),
    "未登录/额度不可用",
  );
  assert.equal(
    usageHeadline({
      providers: [{ provider: "codex", status: "ok" }],
      allUnavailable: false,
      message: null,
    }),
    "1 个额度可用",
  );
  assert.equal(formatWindow(null), "—");
  assert.equal(formatWindow({ usedPercent: 73, windowMinutes: 300, resetsAt: 1, resetDescription: "13:06" }), "73%");
});

test("usage panel only lists status ok providers", () => {
  const usage = {
    providers: [
      { provider: "codex", status: "ok" },
      { provider: "claude", status: "unavailable", error: "未登录" },
      { provider: "kimi", status: "ok" },
    ],
    allUnavailable: false,
    message: null,
  };
  assert.deepEqual(
    availableUsageProviders(usage).map((provider) => provider.provider),
    ["codex", "kimi"],
  );
  assert.equal(availableUsageProviders({ providers: [], allUnavailable: true, message: null }).length, 0);
  assert.equal(
    availableUsageProviders({ providers: [{ provider: "claude", status: "unavailable" }], allUnavailable: false, message: null }).length,
    0,
  );
});

// 实测 `orca account list` 的 Antigravity：顶层 weekly=100 只是 Claude 用满，
// Gemini 的周额度其实只用 21%，所以面板必须按 buckets 分组展示。
const antigravityBuckets = [
  {
    name: "Gemini Models · Weekly",
    group: "Gemini Models",
    windowName: "Weekly Limit Remaining",
    usedPercent: 21,
    windowMinutes: 10080,
    resetsAt: 1797141148000,
    resetDescription: null,
  },
  {
    name: "Gemini Models · Five Hour",
    group: "Gemini Models",
    windowName: "Five Hour Limit Remaining",
    usedPercent: 38,
    windowMinutes: 300,
    resetsAt: 1796627675000,
    resetDescription: null,
  },
  {
    name: "Claude and GPT models",
    group: "Claude and GPT models",
    windowName: "Weekly Limit Remaining",
    usedPercent: 100,
    windowMinutes: 10080,
    resetsAt: 1796968557000,
    resetDescription: null,
  },
];

test("antigravity buckets keep Gemini and Claude usage separate", () => {
  const snapshot = normalizeSnapshot({
    usage: {
      providers: [
        {
          provider: "antigravity",
          status: "ok",
          session: { usedPercent: 38, windowMinutes: 300, resetsAt: 1796627675000, resetDescription: null },
          weekly: { usedPercent: 100, windowMinutes: 10080, resetsAt: 1796968557000, resetDescription: null },
          buckets: antigravityBuckets,
        },
      ],
      allUnavailable: false,
      message: null,
    },
  });
  const antigravity = snapshot.usage.providers[0];
  assert.equal(antigravity.weekly.usedPercent, 100);
  assert.equal(antigravity.buckets.length, 3);
  assert.equal(antigravity.buckets[0].group, "Gemini Models");
  assert.equal(antigravity.buckets[0].usedPercent, 21);
  assert.equal(antigravity.buckets[0].windowMinutes, 10080);
  assert.equal(formatWindow(antigravity.buckets[0]), "21%");
  assert.equal(formatWindow(antigravity.buckets[2]), "100%");
});

test("bucket labels use model groups and derived window names", () => {
  const sorted = sortBucketsForDisplay(antigravityBuckets);
  assert.deepEqual(sorted.map(bucketLabel), [
    "Gemini Models · 5 小时",
    "Gemini Models · 本周",
    "Claude and GPT models · 本周",
  ]);
  assert.equal(formatWindowMinutes(300), "5 小时");
  assert.equal(formatWindowMinutes(10080), "本周");
  assert.equal(formatWindowMinutes(43200), "本月");
  assert.equal(formatWindowMinutes(null), "额度");
  assert.equal(formatRateReset(null, null), "—");
  assert.equal(formatRateReset(1, "13:06"), "13:06");
  assert.match(formatRateReset(1, null), /重置$/);
});

test("missing buckets default to an empty list", () => {
  const snapshot = normalizeSnapshot({
    usage: { providers: [{ provider: "codex", status: "ok" }], allUnavailable: false, message: null },
  });
  assert.deepEqual(snapshot.usage.providers[0].buckets, []);
});

test("usage normalization never carries account identity fields", () => {
  const serialized = JSON.stringify(normalizeSnapshot({
    usage: {
      providers: [
        {
          provider: "antigravity",
          status: "ok",
          email: "miles@example.com",
          accountId: "7d632b05-dc58-4e72-874b-bdf910b0c8d2",
          subject: "111302006551064000423",
          buckets: antigravityBuckets,
        },
      ],
      allUnavailable: false,
      message: null,
    },
  }));
  assert.doesNotMatch(serialized, /miles@example\.com/);
  assert.doesNotMatch(serialized, /7d632b05/);
  assert.doesNotMatch(serialized, /111302006551064000423/);
  assert.doesNotMatch(serialized, /"accountId"|"email"|"subject"/);
});

test("terminal selection prefers connected writable handles and handles empty lists", () => {
  const agent = normalizeSnapshot(rawHealthySnapshot).running.agents[0];
  assert.equal(findTerminalForAgent(agent).handle, "term_1");
  assert.equal(
    findTerminalForAgent({ ...agent, terminals: [] }),
    null,
  );
  assert.equal(
    findTerminalForAgent({
      ...agent,
      terminals: [
        { handle: "term_off", title: null, connected: false, writable: false, worktreeId: "folder:abc" },
        { handle: "term_on", title: null, connected: true, writable: false, worktreeId: "folder:abc" },
      ],
    }).handle,
    "term_on",
  );
});

test("isFolderWorkspace only matches folder workspace ids", () => {
  assert.equal(isFolderWorkspace("folder:abc"), true);
  assert.equal(isFolderWorkspace("  FOLDER:abc  "), true);
  assert.equal(
    isFolderWorkspace("63662d88-42a7-4ff9-b946-34da9f249b8e::E:/Maltese"),
    false,
  );
  assert.equal(isFolderWorkspace(""), false);
  assert.equal(isFolderWorkspace(null), false);
  assert.equal(isFolderWorkspace(undefined), false);
});

test("fetchOrcaSnapshot uses invoke and propagates errors", async () => {
  const calls = [];
  const snapshot = await fetchOrcaSnapshot(false, async (command, args) => {
    calls.push([command, args]);
    return rawHealthySnapshot;
  });
  assert.deepEqual(calls, [["orca_snapshot", { refresh: false }]]);
  assert.equal(snapshot.health.status, "ok");

  await assert.rejects(
    fetchOrcaSnapshot(true, async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
});

test("click actions send only whitelisted Tauri commands", async () => {
  const calls = [];
  const invoker = async (command, args) => {
    calls.push([command, args]);
  };
  await orcaActivateWorktree(
    "63662d88-42a7-4ff9-b946-34da9f249b8e::E:/Maltese",
    invoker,
  );
  await orcaOpenWorktree("folder:abc", invoker);
  await orcaSwitchTerminal("term_1", invoker);
  await orcaOpen(invoker);
  assert.deepEqual(calls, [
    ["orca_activate_worktree", { worktreeId: "63662d88-42a7-4ff9-b946-34da9f249b8e::E:/Maltese" }],
    ["orca_open_worktree", { worktreeId: "folder:abc" }],
    ["orca_switch_terminal", { handle: "term_1" }],
    ["orca_open", undefined],
  ]);
});

test("Orca monitor opens workspaces through the resolving entry", () => {
  const source = readFileSync(
    new URL("../src/plugins/orca-monitor/OrcaMonitor.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /orcaOpenWorktree/);
  assert.doesNotMatch(source, /orcaActivateWorktree/);
});

test("snapshot state keeps last snapshot on failure and clears error on success", () => {
  const previous = hookModule.initialSnapshotState;
  const snapshot = normalizeSnapshot(rawHealthySnapshot);
  const success = hookModule.applySnapshotSuccess(
    { ...previous, error: "旧错误", errorAt: 99 },
    snapshot,
  );
  assert.equal(success.error, null);
  assert.equal(success.errorAt, null);
  assert.equal(success.snapshot.health.status, "ok");

  const failure = hookModule.applySnapshotFailure(success, "timeout", 1234);
  assert.equal(failure.error, "timeout");
  assert.equal(failure.errorAt, 1234);
  assert.equal(failure.snapshot.health.status, "ok");
  assert.equal(failure.loading, false);
});

test("polling is skipped while the page is hidden", () => {
  assert.equal(hookModule.shouldPollNow(true), false);
  assert.equal(hookModule.shouldPollNow(false), true);
});

test("Orca monitor stays a standalone host plugin, not an App page", () => {
  const current = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(
    lineCount(current) <= APP_TSX_LINE_BUDGET,
    "App.tsx line count must stay within the e085352 parent budget",
  );
  assert.doesNotMatch(current, /OrcaMonitor/);
  assert.doesNotMatch(current, /page === "agent"/);
  assert.doesNotMatch(current, /from "\.\/plugins\/orca-monitor/);

  const pluginWindow = readFileSync(
    new URL("../src/plugins/PluginWindow.tsx", import.meta.url),
    "utf8",
  );
  // T-41 起插件窗口改用共享 host 注册表，映射收在 pluginHostRegistry。
  assert.match(pluginWindow, /renderHostPlugin/);
  const registry = readFileSync(
    new URL("../src/plugins/pluginHostRegistry.tsx", import.meta.url),
    "utf8",
  );
  assert.match(registry, /"orca-monitor": \(onNotice\) => <OrcaMonitor onNotice=\{onNotice\} \/>/);
});

test("disabled plugin blocks its open entry", () => {
  const panel = readFileSync(new URL("../src/PluginsPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /if \(!plugin\.builtin && catalog\.disabledIds\.includes\(plugin\.id\)\)/);
  assert.match(panel, /disabled=\{isDisabled\}/);
  assert.match(panel, /setPluginDisabled\(plugin\.id, !catalog\.disabledIds\.includes\(plugin\.id\)\)/);
});

test("new modules stay within the 700/600 line budgets", () => {
  const files = [
    ["src-tauri/src/orca_cli.rs", 700],
    ["src-tauri/src/orca_cli_data.rs", 700],
    ["src-tauri/src/orca_cli_usage.rs", 900],
    ["src/plugins/orca-monitor/OrcaMonitor.tsx", 600],
    ["src/plugins/orca-monitor/OrcaApprovals.tsx", 600],
    ["src/plugins/orca-monitor/OrcaRunning.tsx", 600],
    ["src/plugins/orca-monitor/OrcaUsage.tsx", 600],
    ["src/plugins/orca-monitor/orcaClient.ts", 600],
    ["src/plugins/orca-monitor/useOrcaSnapshot.ts", 600],
    ["src/plugins/orca-monitor/types.ts", 600],
    ["src/plugins/orca-monitor/OrcaMonitor.css", 600],
  ];
  for (const [path, limit] of files) {
    const content = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    assert.ok(lineCount(content) <= limit, `${path} exceeds ${limit} lines`);
  }
});

test("long card titles, workspaces and provider names wrap to two lines, never single-line ellipsis", () => {
  const monitorCss = readFileSync(
    new URL("../src/plugins/orca-monitor/OrcaMonitor.css", import.meta.url),
    "utf8",
  );
  const panelsCss = readFileSync(
    new URL("../src/plugins/orca-monitor/OrcaPanels.css", import.meta.url),
    "utf8",
  );
  const rules = [
    [".orca-card__title", monitorCss],
    [".orca-card__sub span", monitorCss],
    [".orca-provider-name", panelsCss],
  ];
  for (const [selector, css] of rules) {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, `${selector} rule missing`);
    const end = css.indexOf("}", start);
    assert.ok(end > start, `${selector} rule is not closed`);
    const body = css.slice(start, end);
    assert.match(body, /-webkit-line-clamp:\s*2/, `${selector} must clamp to two lines`);
    assert.match(body, /white-space:\s*normal/, `${selector} must allow wrapping`);
    assert.match(body, /text-overflow:\s*clip/, `${selector} must not use an ellipsis`);
    assert.doesNotMatch(body, /white-space:\s*nowrap|text-overflow:\s*ellipsis/, `${selector} regressed to single-line truncation`);
  }
});

test("plugin manifests declare a read-only host plugin", () => {
  const source = JSON.parse(
    readFileSync(new URL("../src/plugins/orca-monitor/plugin.json", import.meta.url), "utf8"),
  );
  const packaged = JSON.parse(
    readFileSync(new URL("../examples/plugins/orca-monitor/plugin.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(source, {
    id: "orca-monitor",
    name: "Orca 监控",
    version: "0.1.0",
    ui: "host",
    capabilities: ["readOnly"],
  });
  // T-71：打包分发的预置清单走 v2 Preset 契约（src/plugins/ 下开发描述保留 readOnly 宿主声明）。
  assert.equal(packaged.schemaVersion, 2);
  assert.equal(packaged.id, "orca-monitor");
  assert.equal(packaged.ui, "host");
  assert.deepEqual(packaged.capabilities, []);
  assert.equal(typeof packaged.license, "string");
  assert.ok(packaged.license.trim().length > 0);
});
