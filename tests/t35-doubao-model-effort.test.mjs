import assert from "node:assert/strict";
import test from "node:test";

// localChat / chatGuard / petChatDoubaoModels 都是纯逻辑；node 里给 window 一个最小替身，
// 并让模块加载时不会真的调用 Tauri（hook 只有渲染时才 invoke）。
globalThis.window = {
  localStorage: {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  },
  dispatchEvent: () => true,
};
globalThis.localStorage = globalThis.window.localStorage;

const {
  catalogStatusText,
  doubaoModelEfforts,
  doubaoModelLabel,
  effortSupportHint,
  effortSupportSummary,
  filterDoubaoModels,
  findDoubaoModel,
  isModelMissing,
} = await import("../src/petChatDoubaoModels.ts");
const { describeChatError, doubaoArgumentMessage } = await import("../src/chatGuard.ts");

// 真实 CLI 2.38.4 `doubao model list` 的节选：GLM 5.4 只有 low/high/max。
const MODELS = [
  {
    id: "person-glm-5-4",
    name: "GLM 5.4",
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    isDefault: false,
  },
  {
    id: "person-deepseek-v4-1-flash-261017",
    name: "DeepSeek V4.1 Flash",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "max",
    isDefault: true,
  },
  {
    id: "seed-lite-7b",
    name: "豆包 2.1 Lite",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

const readyCatalog = {
  status: "ready",
  catalog: { models: MODELS, error: null, fromCache: true, stale: false, fetchedAtMs: 1 },
  error: null,
};

// 场景一：换模型（有效列表模型 / 无效或过期模型）。
test("T-35 模型：按 id 或显示名命中 CLI 列表，过期模型能被识别", () => {
  assert.equal(findDoubaoModel(MODELS, "person-glm-5-4")?.name, "GLM 5.4");
  assert.equal(findDoubaoModel(MODELS, "GLM 5.4")?.id, "person-glm-5-4");
  assert.equal(doubaoModelLabel(MODELS, "person-deepseek-v4-1-flash-261017"), "DeepSeek V4.1 Flash");
  // 已下线的旧模型值：原样显示 + 明确标记不在列表里，提示重选或清空。
  assert.equal(isModelMissing(MODELS, "person-gone-model"), true);
  assert.equal(isModelMissing(MODELS, "GLM 5.4"), false);
  assert.equal(doubaoModelLabel(MODELS, "person-gone-model"), "person-gone-model");
});

test("T-35 模型：搜索按名称/ID 过滤，空关键词返回全部", () => {
  assert.equal(filterDoubaoModels(MODELS, "").length, MODELS.length);
  assert.deepEqual(
    filterDoubaoModels(MODELS, "glm").map((model) => model.id),
    ["person-glm-5-4"],
  );
  assert.deepEqual(
    filterDoubaoModels(MODELS, "deepseek").map((model) => model.id),
    ["person-deepseek-v4-1-flash-261017"],
  );
  assert.deepEqual(filterDoubaoModels(MODELS, "不存在"), []);
});

// 场景二：换强度（支持档位 / 不支持档位自动回退跟随 CLI + 提示且不硬失败）。
test("T-35 强度：按所选模型实际 efforts 判断支持情况", () => {
  assert.deepEqual(doubaoModelEfforts(MODELS, "person-glm-5-4"), ["low", "high", "max"]);
  // GLM 5.4 不支持 xhigh / medium：提示「将自动跟随 CLI」，而不是让用户以为会报错。
  assert.match(effortSupportHint("xhigh", ["low", "high", "max"]), /自动跟随 CLI/);
  assert.match(effortSupportHint("medium", ["low", "high", "max"]), /自动跟随 CLI/);
  assert.equal(effortSupportHint("max", ["low", "high", "max"]), "");
  // 留空（跟随 CLI）永远不带提示。
  assert.equal(effortSupportHint("", ["low"]), "");
  // 未知模型不做限制（后端会用 session 声明兜底）。
  assert.equal(effortSupportHint("xhigh", undefined), "");
  assert.match(effortSupportSummary(["low", "high", "max"]), /low \/ high \/ max/);
  assert.match(effortSupportSummary([]), /没有声明推理强度/);
  assert.equal(effortSupportSummary(undefined), "");
});

// 场景三：旧版 CLI / session 无 configOptions（前端侧：清单拉取失败时的降级文案）。
test("T-35 旧版 CLI：读不到清单时明确提示并默认留空走 CLI 默认", () => {
  const failed = {
    status: "error",
    catalog: null,
    error: "豆包 CLI 没有返回可用模型（可能还没登录）。",
  };
  assert.match(catalogStatusText(failed), /读不到豆包 CLI 模型列表/);
  assert.match(catalogStatusText(failed), /留空走 CLI 默认/);
  assert.match(catalogStatusText(failed), /聊天不受影响/);

  const loading = { status: "loading", catalog: null, error: null };
  assert.match(catalogStatusText(loading), /正在读取/);

  const stale = {
    status: "ready",
    catalog: { models: MODELS, error: "探测超时", fromCache: true, stale: true, fetchedAtMs: 1 },
    error: "探测超时",
  };
  assert.match(catalogStatusText(stale), /3 个可用模型/);
  assert.match(catalogStatusText(stale), /缓存，可能过期/);
});

// 场景四：空值（model / effort 留空走 CLI 默认）。
test("T-35 空值：留空显示 CLI 默认，不算缺失、不给回退提示", () => {
  for (const value of ["", "   "]) {
    assert.equal(doubaoModelLabel(MODELS, value), "CLI 默认模型");
    assert.equal(isModelMissing(MODELS, value), false);
    assert.equal(doubaoModelEfforts(MODELS, value), undefined);
  }
  assert.equal(doubaoModelEfforts(MODELS, "person-glm-5-4")?.length, 3);
});

// 可行动错误文案：当前值 + 可用值（列表或无声明说明）+ 下一步。
test("T-35 参数错误文案包含当前值/可用值/下一步，不被通用兜底盖掉", () => {
  const modelError =
    "豆包 CLI 没有模型「GLM 5.5」（按`doubao model list`校验）。当前值：GLM 5.5。可用模型：GLM 5.4 / DeepSeek V4.1 Flash。下一步：到聊天设置里从列表重选，或把模型留空跟随 CLI 默认（最稳）。";
  const info = describeChatError(modelError, { backend: "doubao" });
  assert.equal(info.code, "CHAT_DOUBAO_ARGUMENTS");
  assert.match(info.message, /当前值：GLM 5\.5/);
  assert.match(info.message, /可用模型：GLM 5\.4/);
  assert.match(info.message, /下一步：/);
  assert.match(info.message, /留空跟随 CLI 默认/);

  const effortError =
    "当前值：xhigh。所选模型 GLM 5.4 不支持这个推理强度，可用档位：Low（low）、High（high）、Maximum（max）。本轮已自动回退为「跟随 CLI」、聊天继续。下一步：到聊天设置或聊天栏选一个可用档位，或保持「跟随 CLI」。";
  const effortInfo = describeChatError(effortError, { backend: "doubao" });
  assert.equal(effortInfo.code, "CHAT_DOUBAO_ARGUMENTS");
  assert.match(effortInfo.message, /当前值：xhigh/);
  assert.match(effortInfo.message, /可用档位：Low（low）/);
  assert.match(effortInfo.message, /跟随 CLI/);
});

test("T-35 旧版通用参数错误也补上当前值/可用值/下一步", () => {
  const legacy = "豆包 CLI 不接受这次的参数：Invalid params: Unknown configuration.";
  const message = doubaoArgumentMessage(legacy);
  assert.match(message, /当前值/);
  assert.match(message, /可用值/);
  assert.match(message, /下一步/);
  // 已知细节（Invalid params）不能被吞掉。
  assert.match(message, /Invalid params: Unknown configuration/);
});

// 兼容：已有豆包错误码不被参数规则抢走。
test("T-35 不回归：鉴权/超时/工具拒绝仍是原错误码", () => {
  assert.equal(describeChatError("豆包 CLI 还没登录：先在终端跑一次 `doubao login`。").code, "CHAT_DOUBAO_AUTH");
  assert.equal(describeChatError("豆包 CLI 超过 45 秒没有回复，已停止（常见原因：CLI 没登录）。").code, "CHAT_DOUBAO_TIMEOUT");
  assert.equal(
    describeChatError("豆包想调用工具（Read（read）），桌宠已按安全策略拒绝并取消这一轮。").code,
    "CHAT_DOUBAO_TOOL_DENIED",
  );
});
