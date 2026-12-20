import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// T-43：默认聊天后端改为豆包 CLI 的纯逻辑单测。
// localChat / chatGuard 是纯逻辑；doubaoCliStatus 的 controller 可注入探测与时钟，
// node 里不需要 Tauri、也不真的跑 CLI。

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => data.clear(),
  };
}

const storage = memoryStorage();
const events = [];
globalThis.window = {
  localStorage: storage,
  dispatchEvent: (event) => {
    events.push(event);
    return true;
  },
};
globalThis.localStorage = storage;

const {
  CHAT_DEFAULT_DECISION_KEY,
  LOCAL_CHAT_STORAGE_KEY,
  LOCAL_CHAT_UPDATED_EVENT,
  loadLocalChatConfig,
  markChatDefaultDecision,
  resetLocalChatConfig,
} = await import("../src/localChat.ts");
const { chatErrorAction } = await import("../src/chatGuard.ts");
const {
  DOUBAO_CLI_LOGIN_EXIT_EVENT,
  DOUBAO_FIX_COMMAND,
  DOUBAO_INSTALL_COMMAND,
  DOUBAO_LOGIN_TIMEOUT_MS,
  DOUBAO_LOGIN_POLL_MS,
  DOUBAO_MANUAL_URL,
  createDoubaoCliStatusController,
  doubaoAuthState,
} = await import("../src/doubaoCliStatus.ts");

function resetStorage(initial = {}) {
  storage.clear();
  for (const [key, value] of Object.entries(initial)) storage.setItem(key, String(value));
  events.length = 0;
}

function waitFor(predicate, timeoutMs = 1_000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const readyInfo = (patch = {}) => ({
  installed: true,
  path: "C:\\doubao.exe",
  version: "2.38.4",
  loggedIn: true,
  authState: "loggedIn",
  fixCommand: null,
  message: "豆包 CLI 2.38.4，已登录。",
  ...patch,
});

test("T-43 新装：没有任何旧数据 → decision=new、默认后端豆包", () => {
  resetStorage();
  assert.equal(markChatDefaultDecision(), "new");
  assert.equal(storage.getItem(CHAT_DEFAULT_DECISION_KEY), "new");
  assert.equal(loadLocalChatConfig().backend, "doubao");
  // 判定写入一次后不再改。
  storage.setItem(CHAT_DEFAULT_DECISION_KEY, "legacy");
  assert.equal(markChatDefaultDecision(), "legacy");
});

test("T-43 老用户：有旧应用数据但没聊天配置 → 保留 DSH", () => {
  resetStorage({ "focusd-island-settings": "{}" });
  assert.equal(markChatDefaultDecision(), "legacy");
  assert.equal(loadLocalChatConfig().backend, "dsh");

  resetStorage({ "focusd-island-todos": "[]" });
  assert.equal(loadLocalChatConfig().backend, "dsh");
});

test("T-43 已有聊天配置：backend 原样保留，不被新默认值改写", () => {
  for (const backend of ["dsh", "local", "doubao"]) {
    resetStorage({
      [LOCAL_CHAT_STORAGE_KEY]: JSON.stringify({ backend, model: "m", baseUrl: "http://x" }),
    });
    assert.equal(loadLocalChatConfig().backend, backend);
  }
  // 即使判定标记是新装，有配置也以用户配置为准。
  resetStorage({
    [CHAT_DEFAULT_DECISION_KEY]: "new",
    [LOCAL_CHAT_STORAGE_KEY]: JSON.stringify({ backend: "dsh" }),
  });
  assert.equal(loadLocalChatConfig().backend, "dsh");
});

test("T-43 配置缺失/非法 backend：按 decision 回退", () => {
  resetStorage({ [LOCAL_CHAT_STORAGE_KEY]: JSON.stringify({ backend: "openai" }) });
  assert.equal(loadLocalChatConfig().backend, "dsh"); // 有聊天配置 → legacy
  resetStorage({
    [CHAT_DEFAULT_DECISION_KEY]: "new",
    [LOCAL_CHAT_STORAGE_KEY]: JSON.stringify({ backend: "openai" }),
  });
  assert.equal(loadLocalChatConfig().backend, "doubao");
});

test("T-43 配置损坏：不抛错、按 decision 回退", () => {
  resetStorage({
    [LOCAL_CHAT_STORAGE_KEY]: "{not-json",
    "focusd-island-position": "{}",
  });
  assert.equal(loadLocalChatConfig().backend, "dsh");
  resetStorage({ [CHAT_DEFAULT_DECISION_KEY]: "new", [LOCAL_CHAT_STORAGE_KEY]: "{not-json" });
  assert.equal(loadLocalChatConfig().backend, "doubao");
});

test("T-43 恢复默认聊天设置：豆包 + 清空 API Key + 事件 + 判定 new", () => {
  resetStorage({
    [CHAT_DEFAULT_DECISION_KEY]: "legacy",
    [LOCAL_CHAT_STORAGE_KEY]: JSON.stringify({
      backend: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "llama3",
      apiKey: "sk-secret",
      doubaoModel: "GLM 5.4",
    }),
  });
  const next = resetLocalChatConfig();
  assert.equal(next.backend, "doubao");
  assert.equal(next.apiKey, "");
  assert.equal(next.doubaoModel, "");
  assert.equal(storage.getItem(CHAT_DEFAULT_DECISION_KEY), "new");
  assert.equal(loadLocalChatConfig().backend, "doubao");
  assert.equal(loadLocalChatConfig().apiKey, "");
  assert.ok(events.some((event) => event.type === LOCAL_CHAT_UPDATED_EVENT));
});

test("T-43 错误码 → 错误区动作：只给豆包专属码", () => {
  assert.equal(chatErrorAction("CHAT_DOUBAO_MISSING"), "install-doubao");
  assert.equal(chatErrorAction("CHAT_DOUBAO_AUTH"), "login-doubao");
  assert.equal(chatErrorAction("CHAT_DOUBAO_ENTERPRISE"), "enterprise-doubao");
  assert.equal(chatErrorAction("CHAT_DOUBAO_STORAGE"), "storage-doubao");
  for (const code of [
    "CHAT_DOUBAO_EXIT",
    "CHAT_DOUBAO_PROTOCOL",
    "CHAT_DOUBAO_ERROR",
    "CHAT_DOUBAO_TIMEOUT",
  ]) {
    assert.equal(chatErrorAction(code), "check-doubao");
  }
  assert.equal(chatErrorAction("CHAT_STOPPED"), null);
  assert.equal(chatErrorAction("CHAT_AUTH"), null);
});

test("T-43 前端探测缓存：60 秒内只调用一次，force 绕过缓存", async () => {
  let calls = 0;
  let nowMs = 1_000;
  const controller = createDoubaoCliStatusController({
    now: () => nowMs,
    probe: async () => {
      calls += 1;
      return readyInfo();
    },
  });
  await controller.refresh(false);
  assert.equal(calls, 1);
  await controller.refresh(false);
  assert.equal(calls, 1, "缓存期内不应重复探测");
  nowMs += 61_000;
  await controller.refresh(false);
  assert.equal(calls, 2);
  await controller.refresh(true);
  assert.equal(calls, 3, "force 必须绕过缓存");
});

test("T-43 探测失败保留上次 info，只写 error", async () => {
  let fail = false;
  const controller = createDoubaoCliStatusController({
    probe: async () => {
      if (fail) throw new Error("probe boom");
      return readyInfo();
    },
  });
  await controller.refresh(false);
  assert.equal(controller.getState().info?.loggedIn, true);
  fail = true;
  const result = await controller.refresh(true);
  assert.equal(result?.loggedIn, true, "失败时返回上次 info");
  assert.equal(controller.getState().info?.installed, true);
  assert.match(controller.getState().error ?? "", /probe boom/);
});

test("T-43 登录轮询：2 秒串行、成功后 stop、成功前不并发", async () => {
  assert.equal(DOUBAO_LOGIN_POLL_MS, 2_000);
  assert.equal(DOUBAO_LOGIN_TIMEOUT_MS, 180_000);
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const controller = createDoubaoCliStatusController({
    pollMs: 5,
    timeoutMs: 1_000,
    probe: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      calls += 1;
      const info = readyInfo({ loggedIn: calls >= 2 });
      active -= 1;
      return info;
    },
    login: async () => ({ started: true, message: "已打开登录控制台" }),
  });
  const result = await controller.startLogin();
  assert.equal(result.started, true);
  await waitFor(() => controller.getState().login.phase === "success", 500);
  assert.equal(controller.getState().info?.loggedIn, true);
  assert.equal(maxActive, 1, "轮询必须串行，不能并发探测");
});

test("T-43 登录轮询：180 秒超时抽象（短超时）后停止并恢复按钮", async () => {
  const controller = createDoubaoCliStatusController({
    pollMs: 5,
    timeoutMs: 40,
    probe: async () => readyInfo({ loggedIn: false }),
    login: async () => ({ started: true, message: "已打开登录控制台" }),
  });
  await controller.startLogin();
  await waitFor(() => controller.getState().login.phase === "timeout", 500);
  assert.equal(controller.getState().login.phase, "timeout");
  assert.match(controller.getState().login.message ?? "", /没有检测到登录/);
});

test("T-43 登录轮询：取消（卸载）后回到 idle，不再探测", async () => {
  let calls = 0;
  const controller = createDoubaoCliStatusController({
    pollMs: 20,
    timeoutMs: 2_000,
    probe: async () => {
      calls += 1;
      return readyInfo({ loggedIn: false });
    },
    login: async () => ({ started: true, message: "已打开登录控制台" }),
  });
  const result = await controller.startLogin();
  await waitFor(() => controller.getState().login.phase === "waiting", 100);
  controller.cancelLogin(result.token);
  assert.equal(controller.getState().login.phase, "idle");
  const before = calls;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls, before, "取消后不应继续轮询");
});

test("T-43 安装命令固定为官方包，不允许自动执行其它脚本", () => {
  assert.equal(DOUBAO_INSTALL_COMMAND, "npm install -g @bytedance/doubao-cli");
  assert.equal(DOUBAO_CLI_LOGIN_EXIT_EVENT, "maltese-doubao-cli-login-exit");
  assert.match(DOUBAO_FIX_COMMAND, /icacls/);
  assert.match(DOUBAO_MANUAL_URL, /user-manual\.md/);
});

test("2.0.9.1 登录 5 秒早退：转 error、停止轮询、提示升级或 --qr=png", async () => {
  let calls = 0;
  const controller = createDoubaoCliStatusController({
    pollMs: 5,
    timeoutMs: 2_000,
    probe: async () => {
      calls += 1;
      return readyInfo({ loggedIn: false, authState: "loginRequired" });
    },
    login: async () => ({ started: true, message: "已打开登录控制台" }),
  });
  await controller.startLogin();
  assert.equal(controller.getState().login.phase, "waiting");
  assert.equal(controller.handleLoginExit({ code: 4, elapsedMs: 1_200 }), true);
  assert.equal(controller.getState().login.phase, "error");
  assert.match(controller.getState().login.message ?? "", /code 4/);
  assert.match(controller.getState().login.message ?? "", /--qr=png/);
  const before = calls;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, before, "早退后不应继续轮询");
  // 0 退出 / 非 waiting 的迟到事件都不应误报。
  assert.equal(controller.handleLoginExit({ code: 0, elapsedMs: 100 }), false);
});

test("2.0.9.1 P1 快退竞态：login resolve 前收到早退事件仍落地 error 且不启动轮询", async () => {
  let probeCalls = 0;
  let resolveLogin;
  const controller = createDoubaoCliStatusController({
    pollMs: 5,
    timeoutMs: 2_000,
    probe: async () => {
      probeCalls += 1;
      return readyInfo({ loggedIn: false, authState: "loginRequired" });
    },
    login: () =>
      new Promise((resolve) => {
        resolveLogin = resolve;
      }),
  });

  const started = controller.startLogin();
  assert.equal(controller.getState().login.phase, "waiting", "发起 invoke 前必须已进入 waiting");
  assert.equal(controller.handleLoginExit({ code: 4, elapsedMs: 30 }), true);
  assert.equal(controller.getState().login.phase, "error");
  assert.match(controller.getState().login.message ?? "", /code 4/);

  resolveLogin({ started: true, message: "已打开登录控制台" });
  const result = await started;
  assert.equal(result.token, 1);
  assert.equal(controller.getState().login.phase, "error", "login resolve 不得覆盖早退 error");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(probeCalls, 0, "早退后绝不启动 180 秒轮询");
});

test("2.0.9.1 authState 五态与老 payload 回退", () => {
  assert.equal(doubaoAuthState({ installed: true, loggedIn: true }), "loggedIn");
  assert.equal(doubaoAuthState({ installed: true, loggedIn: false }), "loginRequired");
  assert.equal(doubaoAuthState({ installed: true, loggedIn: null }), "unknown");
  assert.equal(doubaoAuthState(null), "unknown");
  for (const state of ["loggedIn", "loginRequired", "enterpriseRequired", "authUnavailable", "unknown"]) {
    assert.equal(doubaoAuthState({ installed: true, loggedIn: null, authState: state }), state);
  }
});

// 安全边界（D4/D5/D2）：源码层面锁定关键实现，避免后续改动把「引导」变成「自动执行」。
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("D4 安装引导只打开官方 npm 页 / 复制固定命令，不自动跑 npm 或 shell", () => {
  const setup = source("src/DoubaoCliSetup.tsx");
  assert.match(setup, /openUrl\(DOUBAO_NPM_URL\)/);
  assert.match(setup, /navigator\.clipboard\.writeText\(DOUBAO_INSTALL_COMMAND\)/);
  assert.doesNotMatch(setup, /invoke\(["'][^"']*(npm|install|shell|run_)/i);
  assert.doesNotMatch(setup, /Command::|child_process|exec\(/);
});

test("D5 Rust 登录只跑固定 login，Windows 新控制台，且带防重复", () => {
  const rust = source("src-tauri/src/doubao_cli_status.rs");
  const diag = source("src-tauri/src/doubao_auth_diag.rs");
  assert.match(rust, /command\.arg\("login"\)/);
  assert.match(rust, /CREATE_NEW_CONSOLE/);
  assert.match(rust, /pub fn doubao_cli_login\(app: AppHandle\)/);
  assert.match(rust, /LoginLaunchGuard/);
  assert.match(rust, /guard\.begin\(Instant::now\(\), token\)/);
  // 2.0.9.1 返工：不用 start /WAIT（外层 cmd 恒返回 0），改 cmd /C + 新控制台直传退出码。
  assert.match(rust, /raw_arg/);
  assert.doesNotMatch(rust, /"start", "", "\/WAIT"/);
  assert.doesNotMatch(rust, /\/WAIT/);
  assert.match(diag, /cmd_console_propagates_real_cli_exit_code_and_triggers_early_exit/);
  assert.match(rust, /redact_user_path/);
  assert.match(rust, /DOUBAO_CLI_LOGIN_EXIT_EVENT/);
  assert.match(rust, /early_login_exit_code/);
});

test("2.0.9.1 P1-1 聊天窗错误条消费 login.phase=error 的早退文案", () => {
  const chat = source("src/PetChat.tsx");
  assert.match(chat, /cliStatus\.login\.phase === "error" && cliStatus\.login\.message/);
  assert.match(chat, /setError\(cliStatus\.login\.message\)/);
  const view = source("src/PetChatView.tsx");
  assert.match(view, /cliStatus\.login\.phase === "error"/);
  assert.match(view, /cliStatus\.login\.message/);
});

test("2.0.9.1 P1-2 startDoubaoLogin 在 invoke 前等待两路事件监听", () => {
  const status = source("src/doubaoCliStatus.ts");
  assert.match(status, /await ensureNativeListener\(\)/);
  assert.match(status, /nativeStatusListener/);
  assert.match(status, /nativeLoginExitListener/);
});

test("2.0.9.1 企业态：改用 DSH / 本地模型为主按钮，换企业账号为次按钮", () => {
  const setup = source("src/DoubaoCliSetup.tsx");
  assert.ok(setup.includes('className={authState === "enterpriseRequired" ? "is-primary" : undefined}'));
  assert.ok(setup.includes('className="is-secondary" onClick={() => void openManual()}'));
});

test("2.0.9.1 安全存储只检测 + 给出可复制命令，不自动改 ACL / 不自动 logout", () => {
  const status = source("src-tauri/src/doubao_cli_status.rs");
  const diag = source("src-tauri/src/doubao_auth_diag.rs");
  assert.match(diag, /icacls/);
  assert.match(diag, /\/reset \/T \/C/);
  assert.doesNotMatch(status + diag, /Command::new\(["']icacls/i);
  assert.doesNotMatch(status + diag, /arg\(["']logout["']\)|doubao_cli_logout/i);
});

test("D2 全局恢复默认（App 与 SettingsWindow）都走二次确认 + resetLocalChatConfig", () => {
  const app = source("src/App.tsx");
  const settings = source("src/SettingsWindow.tsx");
  assert.match(app, /<ResetSettingsButton/);
  assert.match(settings, /<ResetSettingsConfirm/);
  for (const text of [app, settings]) {
    assert.match(text, /resetLocalChatConfig\(\)/);
  }
  const dialog = source("src/ResetSettingsConfirm.tsx");
  assert.match(dialog, /t\.settings\.resetConfirm\.body/);
  const zh = source("src/i18n/locales/zh-CN.ts");
  assert.match(zh, /清空聊天 API Key（聊天历史记录保留）/);
});

test("T-43 Rust 拆分：doubao_cli_status ≤ 960 行（2.0.9.1 迁出诊断后仍受控），doubao_chat 保持集成后行数上限", () => {
  const lineCount = (path) => source(path).trimEnd().split(/\r?\n/).length;
  assert.ok(lineCount("src-tauri/src/doubao_cli_status.rs") <= 960);
  assert.ok(lineCount("src-tauri/src/doubao_auth_diag.rs") <= 400);
  // Item #188 P2-01: split integrated chat code incrementally.
  assert.ok(lineCount("src-tauri/src/doubao_chat.rs") <= 1137);
});

test("安全：豆包状态类型不携带 token / 用户 ID / 设备 ID / auth 原文", () => {
  const types = source("src/petChatTypes.ts");
  assert.doesNotMatch(types, /token|deviceId|userId|authOutput|rawAuth/i);
  const status = source("src/doubaoCliStatus.ts");
  assert.doesNotMatch(status, /localStorage\.setItem/i);
});
