import assert from "node:assert/strict";
import test from "node:test";

// localChat / chatGuard 都是纯逻辑，但会读 window.localStorage 与 CustomEvent；
// node 里先放一个最小替身，避免测试依赖真实浏览器。
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

globalThis.window = {
  localStorage: memoryStorage(),
  dispatchEvent: () => true,
};
globalThis.localStorage = globalThis.window.localStorage;

const {
  DOUBAO_SESSION_KEY,
  DOUBAO_EFFORTS,
  LOCAL_CHAT_STORAGE_KEY,
  loadLocalChatConfig,
  normalizeDoubaoEffort,
  saveLocalChatConfig,
  DEFAULT_LOCAL_CHAT,
} = await import("../src/localChat.ts");
const { describeChatError } = await import("../src/chatGuard.ts");

test("豆包 CLI 错误映射成可执行的下一步", () => {
  const auth = describeChatError("豆包 CLI 还没登录：先在终端跑一次 `doubao login`，再回来聊天。");
  assert.equal(auth.code, "CHAT_DOUBAO_AUTH");
  assert.match(auth.message, /doubao login/);

  const missing = describeChatError("没找到豆包 CLI。请先 `npm install -g @bytedance/doubao-cli`");
  assert.equal(missing.code, "CHAT_DOUBAO_MISSING");

  const args = describeChatError("豆包 CLI 不接受这次的参数：--model 参数非法：不支持此模型。");
  assert.equal(args.code, "CHAT_DOUBAO_ARGUMENTS");

  const timeout = describeChatError("豆包 CLI 超过 45 秒没有回复，已停止（常见原因：CLI 没登录）。");
  assert.equal(timeout.code, "CHAT_DOUBAO_TIMEOUT");

  const generic = describeChatError("豆包 CLI 出错：数据不存在（错误码 712017001）");
  assert.equal(generic.code, "CHAT_DOUBAO_ERROR");

  const toolDenied = describeChatError(
    "豆包想调用工具（Read（read）），桌宠已按安全策略拒绝并取消这一轮。",
  );
  assert.equal(toolDenied.code, "CHAT_DOUBAO_TOOL_DENIED");
  assert.match(toolDenied.message, /安全策略/);

  const exit = describeChatError("豆包 CLI 异常退出（退出码 2）：模型参数非法");
  assert.equal(exit.code, "CHAT_DOUBAO_EXIT");
  assert.match(exit.message, /检查 CLI/);

  const protocol = describeChatError("豆包 CLI ACP 协议错误（-32603）：sessionId 无效");
  assert.equal(protocol.code, "CHAT_DOUBAO_PROTOCOL");

  const busy = describeChatError("豆包 CLI 正忙：另一个任务正在跑");
  assert.equal(busy.code, "CHAT_DOUBAO_BUSY");

  const effort = describeChatError("当前豆包模型不支持「ultra」推理强度。可用档位：浅（low）、中（medium）。");
  assert.equal(effort.code, "CHAT_DOUBAO_ARGUMENTS");

  const model = describeChatError("豆包 CLI 没有模型「GLM 5.4」。可用模型：Auto / GLM 5.4。");
  assert.equal(model.code, "CHAT_DOUBAO_ARGUMENTS");
});

test("豆包错误优先于通用的鉴权/超时规则", () => {
  // 「豆包 CLI 还没登录」里也含「登录」字样，必须命中豆包专用分支而不是通用 CHAT_AUTH。
  assert.equal(describeChatError("豆包 CLI 还没登录").code, "CHAT_DOUBAO_AUTH");
  assert.equal(describeChatError("401 unauthorized").code, "CHAT_AUTH");
  // 用户主动停止仍然是「已停止」，不被豆包规则抢走。
  assert.equal(describeChatError("已停止生成。").code, "CHAT_STOPPED");
});

test("豆包后端配置可保存、可读回", () => {
  const saved = saveLocalChatConfig({
    ...DEFAULT_LOCAL_CHAT,
    backend: "doubao",
    doubaoModel: "  GLM 5.4  ",
    doubaoEffort: "max",
  });
  assert.equal(saved.backend, "doubao");
  assert.equal(saved.doubaoModel, "GLM 5.4");
  assert.equal(saved.doubaoEffort, "max");

  const loaded = loadLocalChatConfig();
  assert.equal(loaded.backend, "doubao");
  assert.equal(loaded.doubaoModel, "GLM 5.4");
  assert.equal(loaded.doubaoEffort, "max");
  assert.ok(globalThis.window.localStorage.getItem(LOCAL_CHAT_STORAGE_KEY)?.includes("doubao"));
});

test("未知/非法值回退：后端只认三个值，强度按 CLI 五档原样保留", () => {
  globalThis.window.localStorage.setItem(
    LOCAL_CHAT_STORAGE_KEY,
    JSON.stringify({ backend: "openai", doubaoEffort: "turbo", doubaoModel: 42 }),
  );
  const loaded = loadLocalChatConfig();
  assert.equal(loaded.backend, "dsh");
  assert.equal(loaded.doubaoEffort, "");
  assert.equal(loaded.doubaoModel, "");

  // CLI 2.38.4 的 configOptions.effort 实际是 low/medium/high/xhigh/max 五档：
  // 每一档都必须能原样保存、原样透传，不能再被有损映射吃掉。
  for (const effort of DOUBAO_EFFORTS) {
    assert.equal(normalizeDoubaoEffort(effort.value), effort.value);
  }
  assert.deepEqual(
    DOUBAO_EFFORTS.map((item) => item.value),
    ["", "low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(DOUBAO_EFFORTS.find((item) => item.value === "medium")?.label, "中");
  assert.equal(DOUBAO_EFFORTS.find((item) => item.value === "xhigh")?.label, "很高");

  assert.equal(normalizeDoubaoEffort(undefined), "");
  assert.equal(normalizeDoubaoEffort("MAX"), "");
  // 旧版本存过 ACP 不支持的档位：none/minimal 仍然迁移到 low，避免把非法值发给 CLI。
  assert.equal(normalizeDoubaoEffort("none"), "low");
  assert.equal(normalizeDoubaoEffort("minimal"), "low");
  assert.equal(normalizeDoubaoEffort("turbo"), "");
});

test("五档强度都能保存并在读回时保持一致", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const saved = saveLocalChatConfig({
      ...DEFAULT_LOCAL_CHAT,
      backend: "doubao",
      doubaoModel: "DeepSeek V4.1 Flash",
      doubaoEffort: effort,
    });
    assert.equal(saved.doubaoEffort, effort);
    const loaded = loadLocalChatConfig();
    assert.equal(loaded.doubaoEffort, effort, `读回 ${effort} 不应被改写`);
  }
});

test("豆包会话与 DSH 会话分开存", () => {
  assert.equal(DOUBAO_SESSION_KEY, "focusd-island-pet-chat-doubao-session");
  assert.notEqual(DOUBAO_SESSION_KEY, "focusd-island-pet-chat-session");
});
