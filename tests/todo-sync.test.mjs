// T-70 桌面待办同步前端桥 `src/todoSync.ts` 的真实 Node 26 测试。
//
// 运行方式（需支持 module.registerHooks 与 TS type-stripping 的 Node 版本，如 Node 26）：
//   E:\node.js\node.exe --test tests/todo-sync.test.mjs
// 或直接 import 真实 `../src/todoSync.ts`，用 `registerHooks` 拦截 `@tauri-apps/api/*`、`./localChat` 与 `./petCharacters`。
//
// 覆盖 12 个用例（与 docs/desktop-todo-sync.md §9 一一对应）：
// 1) 常量与纯读取 readPrefillAccountId；2) 非 Tauri 降级状态与零 IPC；
// 3) 非 main 窗口 / 非 Tauri 不自启；4) 仅显式删除发墓碑通知（含 App.tsx deleteTodo 唯一调用点核对）；
// 5) 跨午夜归档滚动不发删除墓碑（行为 + App.tsx rolloverToToday 核对）；6) 本地损坏数据归一为 "[]"；
// 7) runTodoSyncNow 单飞与锁释放；8) 两阶段提交顺序（先写回再 commit）；9) 两阶段提交跳过/免写回分支；
// 10) 请求期间本地并发修改放弃写回不 commit；11) 错误分类（状态码透传 / IPC 拒绝 / LOCAL_STORAGE_WRITE_FAILED）与重试恢复；
// 12) 后台桥事件防抖、applyingLocal 防回环、幂等与清理。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TODO_SYNC_PATH = path.join(ROOT, "src", "todoSync.ts");
const TODOS_KEY = "focusd-island-todos";
const LOCAL_EVENT = "maltese-todos-updated";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@tauri-apps/api/core") return { url: "todo-sync-mock:core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "todo-sync-mock:event", shortCircuit: true };
    if (specifier === "@tauri-apps/api/window") return { url: "todo-sync-mock:window", shortCircuit: true };
    const isTodoSyncParent = (() => {
      try {
        return context.parentURL ? new URL(context.parentURL).pathname.endsWith("/src/todoSync.ts") : false;
      } catch {
        return false;
      }
    })();
    if (isTodoSyncParent && specifier === "./localChat") return { url: "todo-sync-mock:localChat", shortCircuit: true };
    if (isTodoSyncParent && specifier === "./petCharacters") return { url: "todo-sync-mock:petCharacters", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "todo-sync-mock:core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function isTauri() { return Boolean(globalThis.__todoSyncTestState?.tauri); }
          export function invoke(cmd, args) { return globalThis.__todoSyncTestState.invoke(cmd, args); }
        `,
      };
    }
    if (url === "todo-sync-mock:event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function listen(name, cb) { return globalThis.__todoSyncTestState.listen(name, cb); }
        `,
      };
    }
    if (url === "todo-sync-mock:window") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function getCurrentWindow() { return { label: globalThis.__todoSyncTestState.windowLabel }; }
        `,
      };
    }
    if (url === "todo-sync-mock:localChat") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function loadLocalChatConfig() { return globalThis.__todoSyncTestState.localChatConfig(); }`,
      };
    }
    if (url === "todo-sync-mock:petCharacters") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function loadPetCharacter() { return globalThis.__todoSyncTestState.petCharacter(); }`,
      };
    }
    return nextLoad(url, context);
  },
});

const STATUS_ON = {
  ok: true,
  enabled: true,
  loggedIn: true,
  needsLogin: false,
  cloudClearedPaused: false,
  accountId: "acct-1",
  lastSeq: 12,
  lastSyncAtMs: 1_700_000_000_000,
  quarantinedCount: 0,
  lastErrorCode: "",
  syncing: false,
};

const STATUS_OFF = {
  ok: false,
  enabled: false,
  loggedIn: false,
  needsLogin: false,
  cloudClearedPaused: false,
  accountId: null,
  lastSeq: 0,
  lastSyncAtMs: 0,
  quarantinedCount: 0,
  lastErrorCode: "",
  syncing: false,
};

let moduleSeq = 0;

function installHarness({ tauri = false, label = "pinned-todo", initialTodos = [{ id: "t1", title: "原本地", completed: false, createdAt: 1000 }] } = {}) {
  const store = new Map();
  const getKeys = [];
  const setItemCalls = [];
  const dispatchedTypes = [];
  const invokeCalls = [];
  const listenCalls = [];
  const unlistenCalls = [];
  const trace = [];
  const timers = new Map();
  const activeListeners = new Map();
  let timerSeq = 0;
  const target = new EventTarget();

  const state = {
    tauri,
    windowLabel: label,
    setItemError: null,
    store,
    getKeys,
    setItemCalls,
    dispatchedTypes,
    invokeCalls,
    listenCalls,
    unlistenCalls,
    trace,
    timers,
    activeListeners,
    localChatConfig: () => ({ baseUrl: "http://127.0.0.1:11434", model: "qwen-local", apiKey: "" }),
    petCharacter: () => "xiaojimao",
    invoke: async (cmd, args) => {
      invokeCalls.push([cmd, args]);
      if (cmd === "todo_sync_status") return { ...STATUS_ON };
      return {};
    },
    listen: async (name, cb) => {
      listenCalls.push({ name, cb });
      return () => {
        unlistenCalls.push(name);
      };
    },
  };

  const localStorageMock = {
    getItem(key) {
      getKeys.push(key);
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      setItemCalls.push([key, String(value)]);
      trace.push(`storage:setItem:${key}`);
      if (state.setItemError) throw state.setItemError;
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };

  store.set(TODOS_KEY, JSON.stringify(initialTodos));

  const win = {
    localStorage: localStorageMock,
    addEventListener(type, fn, ...rest) {
      if (!activeListeners.has(type)) activeListeners.set(type, new Set());
      activeListeners.get(type).add(fn);
      return target.addEventListener(type, fn, ...rest);
    },
    removeEventListener(type, fn, ...rest) {
      activeListeners.get(type)?.delete(fn);
      return target.removeEventListener(type, fn, ...rest);
    },
    dispatchEvent(ev) {
      dispatchedTypes.push(ev.type);
      if (ev.type === LOCAL_EVENT) trace.push(`event:${ev.type}`);
      return target.dispatchEvent(ev);
    },
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  globalThis.__todoSyncTestState = state;
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: win });
  return { state, win, store, timers, getKeys, setItemCalls, dispatchedTypes, invokeCalls, listenCalls, unlistenCalls, trace, activeListeners };
}

async function loadModule(tag) {
  moduleSeq += 1;
  const url = `${pathToFileURL(TODO_SYNC_PATH).href}?case=${encodeURIComponent(`${tag}-${moduleSeq}`)}`;
  return import(url);
}

function flushTasks(rounds = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) {
    p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return p;
}

function extractBlock(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.notEqual(s, -1, `未找到 ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.notEqual(e, -1, `未找到 ${endMarker}（从 ${startMarker} 起）`);
  return src.slice(s, e + endMarker.length).replace(/\r\n/g, "\n");
}

test("1. 常量与纯读取：TODOS_STORAGE_KEY 固定，readPrefillAccountId 只读 session 的 account_id 且容错", async () => {
  const { state, store, getKeys } = installHarness({ tauri: false });
  const mod = await loadModule("prefill");

  assert.equal(mod.TODOS_STORAGE_KEY, "focusd-island-todos");

  store.set("maltese-relation:session", JSON.stringify({ account_id: "acc-xyz", device_token: "secret-token", refresh_token: "refresh-secret" }));
  assert.equal(mod.readPrefillAccountId(), "acc-xyz");
  assert.deepEqual(getKeys, ["maltese-relation:session"], "只读预填 session 键，不读取其它 token 存储键");
  assert.equal(state.invokeCalls.length, 0, "纯读取不发 IPC");

  store.set("maltese-relation:session", "{bad-json");
  assert.equal(mod.readPrefillAccountId(), "");
  store.set("maltese-relation:session", JSON.stringify({ account_id: 12345 }));
  assert.equal(mod.readPrefillAccountId(), "");
  store.delete("maltese-relation:session");
  assert.equal(mod.readPrefillAccountId(), "");
});

test("2. 非 Tauri 降级：runTodoSyncNow 返回结构化关闭状态，模型注入/显式删除/启动桥均零 IPC", async () => {
  const { state, listenCalls } = installHarness({ tauri: false, label: "main" });
  const mod = await loadModule("non-tauri-degrade");

  const st = await mod.runTodoSyncNow();
  assert.deepEqual(st, STATUS_OFF);

  await mod.syncChatRelayModelConfig();
  mod.notifyTodoExplicitlyDeleted("todo-1");
  const cleanup = mod.startTodoSyncBridge();
  assert.equal(typeof cleanup, "function");
  cleanup();
  await flushTasks();
  assert.equal(state.invokeCalls.length, 0);
  assert.equal(listenCalls.length, 0);
});

test("3. 自启边界：非 main 窗口与非 Tauri 加载模块不自启后台桥，不拉状态也不订阅事件", async () => {
  const nonMain = installHarness({ tauri: true, label: "pinned-todo" });
  await loadModule("non-main-autostart");
  await flushTasks();
  assert.equal(nonMain.state.invokeCalls.length, 0);
  assert.equal(nonMain.listenCalls.length, 0);

  const nonTauri = installHarness({ tauri: false, label: "main" });
  const mod = await loadModule("non-tauri-autostart");
  await flushTasks();
  assert.equal(nonTauri.state.invokeCalls.length, 0);
  assert.equal(nonTauri.listenCalls.length, 0);

  nonMain.state.tauri = true;
  nonMain.state.windowLabel = "pinned-todo";
  const cleanup = mod.startTodoSyncBridge();
  await flushTasks();
  assert.equal(nonMain.listenCalls.length, 0);
  assert.equal((nonMain.state.activeListeners.get("maltese-todos-updated")?.size ?? 0), 0);
  cleanup();
});

test("4. 仅显式删除发墓碑：非空 id 转发 note_explicit_delete，空 id / 非 Tauri / IPC 失败均静默，App.tsx 唯一调用点是 deleteTodo", async () => {
  const { state } = installHarness({ tauri: true, label: "main" });
  state.invoke = async (cmd, args) => {
    state.invokeCalls.push([cmd, args]);
  };
  const mod = await loadModule("explicit-delete");
  state.invokeCalls.length = 0;

  mod.notifyTodoExplicitlyDeleted("todo-a");
  mod.notifyTodoExplicitlyDeleted("");
  await flushTasks();
  assert.deepEqual(state.invokeCalls, [["todo_sync_note_explicit_delete", { id: "todo-a" }]]);

  // IPC 拒绝被吞掉，不向 UI 抛异常
  state.invoke = async (cmd, args) => {
    state.invokeCalls.push([cmd, args]);
    throw new Error("IPC_UNAVAILABLE");
  };
  mod.notifyTodoExplicitlyDeleted("todo-b");
  await flushTasks();

  // 非 Tauri 不发 IPC
  const nonTauri = installHarness({ tauri: false });
  state.invoke = nonTauri.state.invoke;
  mod.notifyTodoExplicitlyDeleted("todo-c");
  await flushTasks();
  assert.equal(nonTauri.state.invokeCalls.length, 0);

  // 源码静态核对：App.tsx 仅 deleteTodo 调用 notifyTodoExplicitlyDeleted
  const appSrc = readFileSync(path.join(ROOT, "src", "App.tsx"), "utf8").replace(/\r\n/g, "\n");
  assert.equal((appSrc.match(/notifyTodoExplicitlyDeleted\(/g) ?? []).length, 1, "App.tsx 中 notifyTodoExplicitlyDeleted( 只允许 deleteTodo 一处调用");
  const deleteSlice = extractBlock(appSrc, "const deleteTodo = useCallback(", "}, []);");
  assert.ok(deleteSlice.includes("notifyTodoExplicitlyDeleted(id)"));
  assert.ok(deleteSlice.includes("todo.id !== id"));
});

test("5. 跨午夜归档不发删除墓碑：结转 localStorage 与 maltese-todos-updated 只触发合并同步，rolloverToToday 不调用删除通知", async () => {
  const initial = [
    { id: "open-1", title: "未完成要结转", completed: false, createdAt: 1000 },
    { id: "done-1", title: "已完成归档", completed: true, createdAt: 900, completedAt: 2000 },
  ];
  const { state, win, store } = installHarness({ tauri: false, label: "main", initialTodos: initial });
  const mod = await loadModule("midnight-rollover");

  state.tauri = true;
  state.invoke = async (cmd, args) => {
    state.invokeCalls.push([cmd, args]);
    if (cmd === "todo_sync_sync_now") {
      return {
        status: { ...STATUS_ON },
        commitToken: "tok-rollover",
        sourceLocalTodosJson: args.localTodosJson,
        localTodosJson: args.localTodosJson,
        needsCommit: false,
      };
    }
    return {};
  };

  // 模拟 App.tsx rolloverToToday 将未完成项写回 localStorage 后派发刷新事件
  const carried = initial.filter((todo) => !todo.completed);
  store.set(TODOS_KEY, JSON.stringify(carried));
  win.dispatchEvent(new CustomEvent(LOCAL_EVENT));
  await flushTasks();

  const st = await mod.runTodoSyncNow();
  assert.equal(st.ok, true);

  const deleteIpc = state.invokeCalls.filter(([cmd]) => cmd === "todo_sync_note_explicit_delete");
  assert.deepEqual(deleteIpc, [], "跨午夜归档与同步过程中绝不产生显式删除 IPC");
  const syncCalls = state.invokeCalls.filter(([cmd]) => cmd === "todo_sync_sync_now");
  assert.equal(syncCalls.length, 1);
  assert.deepEqual(JSON.parse(syncCalls[0][1].localTodosJson), carried);

  const appSrc = readFileSync(path.join(ROOT, "src", "App.tsx"), "utf8").replace(/\r\n/g, "\n");
  const rolloverSlice = extractBlock(appSrc, "const rolloverToToday = useCallback(", "setCurrentTodoDate(nextDate);");
  assert.ok(rolloverSlice.includes("todos.filter((todo) => !todo.completed)"));
  assert.ok(rolloverSlice.includes("setTodos(carriedTodos)"));
  assert.equal(rolloverSlice.includes("notifyTodoExplicitlyDeleted"), false, "rolloverToToday 不得调用显式删除通知");
  assert.equal(rolloverSlice.includes("deleteTodo("), false, "rolloverToToday 不得调用 deleteTodo");
});

test("6. 核心输入容错：localStorage 缺失 / 空串 / 非法 JSON / 非数组统一传 \"[]\"，合法数组原样透传以保持字符串比对", async () => {
  const { state, store } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("raw-todos-normalize");

  const received = [];
  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_sync_now") {
      received.push(args.localTodosJson);
      return {
        status: { ...STATUS_ON },
        commitToken: "",
        sourceLocalTodosJson: args.localTodosJson,
        localTodosJson: args.localTodosJson,
        needsCommit: false,
      };
    }
    return {};
  };

  const invalidRaws = [null, "", "not-json{", '{"id":"x"}', "null", "42", '"string"'];
  for (const raw of invalidRaws) {
    if (raw === null) store.delete(TODOS_KEY);
    else store.set(TODOS_KEY, raw);
    await mod.runTodoSyncNow();
  }
  assert.deepEqual(received, invalidRaws.map(() => "[]"));

  const validRaw = '[  {"id":"t1","title":"保留空白格式","completed":false}  ]';
  store.set(TODOS_KEY, validRaw);
  await mod.runTodoSyncNow();
  assert.equal(received.at(-1), validRaw, "合法数组必须原样字符串透传，否则 sourceLocalTodosJson 严格比对会误判");
});

test("7. 单飞保护：并发 runTodoSyncNow 返回同一 Promise 且只发一次 sync_now，结束后释放 inFlight", async () => {
  const { state } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("single-flight");

  let release = null;
  let syncCalls = 0;
  state.invoke = (cmd, args) => {
    if (cmd === "todo_sync_sync_now") {
      syncCalls += 1;
      return new Promise((resolve) => {
        release = () => resolve({
          status: { ...STATUS_ON, lastSeq: 13 },
          commitToken: "",
          sourceLocalTodosJson: args.localTodosJson,
          localTodosJson: args.localTodosJson,
          needsCommit: false,
        });
      });
    }
    return Promise.resolve({});
  };

  const p1 = mod.runTodoSyncNow();
  const p2 = mod.runTodoSyncNow();
  assert.strictEqual(p1, p2, "并发调用应复用同一个 inFlight Promise");
  await flushTasks(2);
  assert.equal(syncCalls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.lastSeq, 13);
  assert.equal(r2.lastSeq, 13);

  // 上一轮 settle 后 inFlight 已清空，可发起新一轮同步
  const p3 = mod.runTodoSyncNow();
  await flushTasks(2);
  assert.equal(syncCalls, 2);
  release();
  await p3;
});

test("8. 两阶段提交成功路径：先写回 localStorage 并派发 maltese-todos-updated，再提交 commitToken", async () => {
  const { state, trace, store } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("commit-success");
  const mergedJson = JSON.stringify([{ id: "t1", title: "远端合并后", completed: false, createdAt: 1000 }]);

  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_sync_now") {
      return {
        status: { ...STATUS_ON, lastSeq: 21 },
        commitToken: "tok-ok-21",
        sourceLocalTodosJson: args.localTodosJson,
        localTodosJson: mergedJson,
        needsCommit: true,
      };
    }
    if (cmd === "todo_sync_commit_local_write") {
      trace.push(`commit:${args.commitToken}`);
      assert.equal(store.get(TODOS_KEY), mergedJson, "commit_local_write 调用时 localStorage 必须已写入合并结果");
      return true;
    }
    return {};
  };

  const st = await mod.runTodoSyncNow();
  assert.equal(st.lastSeq, 21);
  assert.equal(store.get(TODOS_KEY), mergedJson);
  assert.deepEqual(trace, [
    `storage:setItem:${TODOS_KEY}`,
    `event:${LOCAL_EVENT}`,
    "commit:tok-ok-21",
  ]);
});

test("9. 两阶段提交门控：needsCommit=false 或空 token 不写回不提交；内容相同免写回但仍提交游标", async () => {
  const { state, store, setItemCalls, dispatchedTypes } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("commit-gates");

  let response = null;
  const commits = [];
  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_sync_now") return response(args);
    if (cmd === "todo_sync_commit_local_write") {
      commits.push(args);
      return true;
    }
    return {};
  };

  // A. needsCommit=false
  const rawA = store.get(TODOS_KEY);
  response = (args) => ({
    status: { ...STATUS_ON },
    commitToken: "tok-skip-a",
    sourceLocalTodosJson: args.localTodosJson,
    localTodosJson: JSON.stringify([{ id: "srv", title: "不该写入", completed: false, createdAt: 1 }]),
    needsCommit: false,
  });
  await mod.runTodoSyncNow();
  assert.equal(store.get(TODOS_KEY), rawA);
  assert.equal(commits.length, 0);
  assert.equal(setItemCalls.length, 0);

  // B. needsCommit=true 但 commitToken 为空
  response = (args) => ({
    status: { ...STATUS_ON },
    commitToken: "",
    sourceLocalTodosJson: args.localTodosJson,
    localTodosJson: JSON.stringify([{ id: "srv2", title: "空 token", completed: false, createdAt: 1 }]),
    needsCommit: true,
  });
  await mod.runTodoSyncNow();
  assert.equal(store.get(TODOS_KEY), rawA);
  assert.equal(commits.length, 0);
  assert.equal(setItemCalls.length, 0);

  // C. 合并结果与本地完全一致：免 setItem / 免事件，仍 commit
  response = (args) => ({
    status: { ...STATUS_ON, lastSeq: 30 },
    commitToken: "tok-same-c",
    sourceLocalTodosJson: args.localTodosJson,
    localTodosJson: args.localTodosJson,
    needsCommit: true,
  });
  const beforeDispatch = dispatchedTypes.filter((t) => t === LOCAL_EVENT).length;
  const st = await mod.runTodoSyncNow();
  assert.equal(st.lastSeq, 30);
  assert.equal(setItemCalls.length, 0, "localTodosJson 未变化时不重复写 localStorage");
  assert.equal(dispatchedTypes.filter((t) => t === LOCAL_EVENT).length, beforeDispatch, "内容未变时不派发刷新事件");
  assert.deepEqual(commits, [{ commitToken: "tok-same-c" }]);
});

test("10. 两阶段提交回滚保护：请求期间用户修改 localStorage 时放弃写回与 commit，保留用户输入", async () => {
  const { state, store } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("commit-abort-conflict");

  let release = null;
  let commitCalls = 0;
  state.invoke = (cmd, args) => {
    if (cmd === "todo_sync_sync_now") {
      return new Promise((resolve) => {
        release = () => resolve({
          status: { ...STATUS_ON, lastSeq: 40 },
          commitToken: "tok-conflict",
          sourceLocalTodosJson: args.localTodosJson,
          localTodosJson: JSON.stringify([{ id: "remote", title: "远端结果", completed: false, createdAt: 2 }]),
          needsCommit: true,
        });
      });
    }
    if (cmd === "todo_sync_commit_local_write") {
      commitCalls += 1;
      return Promise.resolve(true);
    }
    return Promise.resolve({});
  };

  const p = mod.runTodoSyncNow();
  const userEdited = JSON.stringify([
    { id: "t1", title: "原本地", completed: false, createdAt: 1000 },
    { id: "user-new", title: "用户中途输入", completed: false, createdAt: 3000 },
  ]);
  store.set(TODOS_KEY, userEdited);
  release();
  const st = await p;

  assert.equal(st.lastSeq, 40, "冲突放弃本轮写回时仍返回 Rust 合并状态");
  assert.equal(store.get(TODOS_KEY), userEdited, "用户中途输入绝不被远端快照覆盖");
  assert.equal(commitCalls, 0, "放弃写回时不得提交 commitToken，下轮从旧游标重拉幂等合并");
});

test("11. 错误分类与恢复：needsLogin/cloudCleared 状态透传、IPC 拒绝不 commit、写盘失败抛 LOCAL_STORAGE_WRITE_FAILED 且均可重试", async () => {
  const { state, store } = installHarness({ tauri: true, label: "main" });
  const mod = await loadModule("error-taxonomy");
  const commits = [];
  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_commit_local_write") {
      commits.push(args);
      return true;
    }
    return {};
  };

  // A. Rust 结构化业务状态（needsLogin / cloudClearedPaused / lastErrorCode）原样透传给 UI，不抛异常也不 commit
  const statusNeedsLogin = { ...STATUS_ON, ok: false, enabled: true, loggedIn: false, needsLogin: true, lastErrorCode: "NEEDS_LOGIN" };
  state.invoke = async (cmd) => {
    if (cmd === "todo_sync_sync_now") {
      return { status: statusNeedsLogin, commitToken: "", sourceLocalTodosJson: "[]", localTodosJson: "[]", needsCommit: false };
    }
    return {};
  };
  const stLogin = await mod.runTodoSyncNow();
  assert.equal(stLogin.needsLogin, true);
  assert.equal(stLogin.lastErrorCode, "NEEDS_LOGIN");

  const statusCleared = { ...STATUS_ON, ok: false, cloudClearedPaused: true, lastErrorCode: "CLOUD_CLEARED_PAUSED" };
  state.invoke = async (cmd) => {
    if (cmd === "todo_sync_sync_now") {
      return { status: statusCleared, commitToken: "tok-cleared", sourceLocalTodosJson: "[]", localTodosJson: "[]", needsCommit: false };
    }
    return {};
  };
  const stCleared = await mod.runTodoSyncNow();
  assert.equal(stCleared.cloudClearedPaused, true);
  assert.equal(stCleared.lastErrorCode, "CLOUD_CLEARED_PAUSED");

  // B. IPC 抛出静态错误码：原样 reject，不写 localStorage、不 commit，且 inFlight 清空允许重试
  const rawBefore = store.get(TODOS_KEY);
  state.invoke = async (cmd) => {
    if (cmd === "todo_sync_sync_now") throw new Error("RATE_LIMITED");
    if (cmd === "todo_sync_commit_local_write") {
      commits.push(cmd);
      return true;
    }
    return {};
  };
  await assert.rejects(mod.runTodoSyncNow(), /RATE_LIMITED/);
  assert.equal(store.get(TODOS_KEY), rawBefore);

  // C. 本地 setItem 失败：抛 LOCAL_STORAGE_WRITE_FAILED，不 commit，不清空用户旧 localStorage，恢复后下一次可成功
  const okMerged = JSON.stringify([{ id: "ok", title: "恢复后合并", completed: false, createdAt: 1 }]);
  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_sync_now") {
      return {
        status: { ...STATUS_ON, lastSeq: 55 },
        commitToken: "tok-after-error",
        sourceLocalTodosJson: args.localTodosJson,
        localTodosJson: okMerged,
        needsCommit: true,
      };
    }
    if (cmd === "todo_sync_commit_local_write") {
      commits.push(args.commitToken);
      return true;
    }
    return {};
  };
  state.setItemError = new Error("QuotaExceededError");
  await assert.rejects(mod.runTodoSyncNow(), /LOCAL_STORAGE_WRITE_FAILED/);
  assert.equal(store.get(TODOS_KEY), rawBefore, "setItem 抛错后 localStorage 仍为原值");
  assert.deepEqual(commits, [], "写回本地失败时绝不 commit 游标");

  // 下一次重试（inFlight 已释放）成功写回并 commit
  state.setItemError = null;
  const stRecovered = await mod.runTodoSyncNow();
  assert.equal(stRecovered.lastSeq, 55);
  assert.equal(store.get(TODOS_KEY), okMerged);
  assert.deepEqual(commits, ["tok-after-error"]);
});

test("12. 后台桥事件与防回环：幂等启停、外部事件 3s 防抖、自身写回不触发二次同步、tick 立即同步、清理完整", async () => {
  const { state, win, listenCalls, unlistenCalls, activeListeners, timers } = installHarness({
    tauri: false,
    label: "main",
  });
  const mod = await loadModule("bridge-events");

  let syncNowCount = 0;
  state.tauri = true;
  state.windowLabel = "main";
  state.invoke = async (cmd, args) => {
    if (cmd === "todo_sync_status") return { ...STATUS_ON, enabled: true, loggedIn: true };
    if (cmd === "todo_sync_sync_now") {
      syncNowCount += 1;
      return {
        status: { ...STATUS_ON },
        commitToken: `tok-auto-${syncNowCount}`,
        sourceLocalTodosJson: args.localTodosJson,
        localTodosJson: JSON.stringify([{ id: "auto", title: `自动合并-${syncNowCount}`, completed: false, createdAt: 1 }]),
        needsCommit: true,
      };
    }
    return {};
  };

  const stop1 = mod.startTodoSyncBridge();
  const stop2 = mod.startTodoSyncBridge();
  assert.strictEqual(stop1, stop2, "重复启动返回同一清理函数");
  await flushTasks();

  assert.deepEqual(listenCalls.map((l) => l.name).sort(), ["todo-sync-changed", "todo-sync-tick"]);
  assert.equal(timers.size, 1, "启动时 enabled&&loggedIn 应排定 4s 初始同步");
  assert.equal([...timers.values()][0].ms, 4000);

  // 隔离启动定时器，专测外部变更防抖
  timers.clear();
  syncNowCount = 0;

  // 外部变更事件只防抖 3s，不立即同步
  win.dispatchEvent(new CustomEvent(LOCAL_EVENT));
  assert.equal(syncNowCount, 0);
  assert.equal(timers.size, 1);
  const [entry] = [...timers.entries()];
  assert.equal(entry[1].ms, 3000);

  timers.delete(entry[0]);
  entry[1].fn();
  await flushTasks();
  assert.equal(syncNowCount, 1, "防抖到点后执行一轮同步");
  // 桥自身写回派发的 maltese-todos-updated 处于 applyingLocal=true 窗口内，被忽略不排新 timer（防回环）
  assert.equal(timers.size, 0, "桥自身写回事件不得排定回声同步定时器");

  // tick 立即触发同步（无 3s 防抖）
  const tickListener = listenCalls.find((l) => l.name === "todo-sync-tick");
  tickListener.cb();
  await flushTasks();
  assert.equal(syncNowCount, 2);
  assert.equal(timers.size, 0);

  // storage 键过滤
  win.dispatchEvent(Object.assign(new Event("storage"), { key: "unrelated-key" }));
  assert.equal(timers.size, 0);
  win.dispatchEvent(Object.assign(new Event("storage"), { key: TODOS_KEY }));
  assert.equal(timers.size, 1);

  // 清理：撤销 timer、解绑 window 事件与 Rust listen
  stop1();
  assert.equal(timers.size, 0);
  assert.deepEqual(unlistenCalls.slice().sort(), ["todo-sync-changed", "todo-sync-tick"]);
  for (const type of ["storage", LOCAL_EVENT, "focus"]) {
    assert.equal(activeListeners.get(type)?.size ?? 0, 0, `清理后应移除 window 监听 ${type}`);
  }

  // 清理后可重新启动新实例
  const stop3 = mod.startTodoSyncBridge();
  assert.notStrictEqual(stop3, stop1);
  await flushTasks();
  stop3();
  assert.equal(timers.size, 0);
});
