// T-70 桌面待办双向同步前端桥接（仅主窗口挂载循环）。
//
// 职责边界：
// - 负责读写渲染进程的 `localStorage["focusd-island-todos"]`，Rust 侧只持有游标/基线/隔离区 SQLite；
// - 两阶段提交：调 `todo_sync_sync_now` 拿到合并后的 JSON 与 commitToken → 仅当本地 localStorage
//   在请求期间未被用户并发改动时写回并派发 `maltese-todos-updated`（让 App.tsx / PinnedTodo 立即刷新）→
//   再调 `todo_sync_commit_local_write` 原子提交游标与基线；若写回前用户改了本地，则放弃本轮写回与提交，
//   下轮从旧游标重拉幂等合并，绝不丢本地输入；
// - 显式删除入口 `notifyTodoExplicitlyDeleted(id)` 通知 Rust 登记墓碑，跨午夜归档绝不调用它；
// - 绝不 import "./App"，绝不读取 `focusd-island-archives` 等日记/归档键。

import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadLocalChatConfig } from "./localChat";
import { loadPetCharacter } from "./petCharacters";

export const TODOS_STORAGE_KEY = "focusd-island-todos";
const RELATION_SESSION_KEY = "maltese-relation:session";
const LOCAL_TODOS_EVENT = "maltese-todos-updated";

export interface TodoSyncStatus {
  ok: boolean;
  enabled: boolean;
  loggedIn: boolean;
  needsLogin: boolean;
  cloudClearedPaused: boolean;
  accountId: string | null;
  lastSeq: number;
  lastSyncAtMs: number;
  quarantinedCount: number;
  lastErrorCode: string;
  syncing: boolean;
}

interface TodoSyncRunResult {
  status: TodoSyncStatus;
  commitToken: string;
  sourceLocalTodosJson: string;
  localTodosJson: string;
  needsCommit: boolean;
}

function readRawLocalTodos(): string {
  try {
    const raw = window.localStorage.getItem(TODOS_STORAGE_KEY);
    if (!raw) return "[]";
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? raw : "[]";
  } catch {
    return "[]";
  }
}

function isCurrentMainWindow(): boolean {
  if (!isTauri()) return false;
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return false;
  }
}

/** 关系插件 session 中只读预填 account_id（绝不复用它的 device_token，会话完全隔离）。 */
export function readPrefillAccountId(): string {
  try {
    const raw = window.localStorage.getItem(RELATION_SESSION_KEY);
    if (!raw) return "";
    const parsed = JSON.parse(raw) as { account_id?: unknown };
    return typeof parsed.account_id === "string" ? parsed.account_id : "";
  } catch {
    return "";
  }
}

/** App.tsx 显式删除待办时调用；跨午夜归档 / 定时清理绝不调用。 */
export function notifyTodoExplicitlyDeleted(id: string): void {
  if (!isTauri() || !id) return;
  void invoke("todo_sync_note_explicit_delete", { id }).catch(() => undefined);
}

/** 把当前本地模型接口配置（baseUrl/model/apiKey）与角色注入 Rust 内存（绝不落盘）。 */
export async function syncChatRelayModelConfig(): Promise<void> {
  if (!isTauri()) return;
  try {
    const cfg = loadLocalChatConfig();
    const rawCharacter = loadPetCharacter();
    const character = rawCharacter === "xiaobai" ? "xiaobai" : "xiaojimao";
    await invoke("chat_relay_configure_model", {
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey ? cfg.apiKey : null,
      character,
    });
  } catch {
    // 模型未配置时由 Rust 记静态码 MODEL_CONFIG_MISSING，不弹窗打扰。
  }
}

let inFlight: Promise<TodoSyncStatus> | null = null;
let applyingLocal = false;

async function runTodoSyncOnceInner(): Promise<TodoSyncStatus> {
  const rawForInvoke = readRawLocalTodos();
  const result = await invoke<TodoSyncRunResult>("todo_sync_sync_now", {
    localTodosJson: rawForInvoke,
  });

  if (result.needsCommit && result.commitToken) {
    const currentRaw = readRawLocalTodos();
    // 仅当本轮请求期间 localStorage 未被用户修改时才写回合并结果并提交游标。
    if (currentRaw === result.sourceLocalTodosJson) {
      if (currentRaw !== result.localTodosJson) {
        try {
          window.localStorage.setItem(TODOS_STORAGE_KEY, result.localTodosJson);
        } catch {
          throw new Error("LOCAL_STORAGE_WRITE_FAILED");
        }
        applyingLocal = true;
        try {
          window.dispatchEvent(new CustomEvent(LOCAL_TODOS_EVENT));
        } finally {
          applyingLocal = false;
        }
      }
      await invoke("todo_sync_commit_local_write", { commitToken: result.commitToken });
    }
  }
  return result.status;
}

/** 带单飞保护的立即同步入口（主窗口有效；非 Tauri 返回空状态）。 */
export function runTodoSyncNow(): Promise<TodoSyncStatus> {
  if (!isTauri()) {
    return Promise.resolve({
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
    });
  }
  if (inFlight) return inFlight;
  inFlight = runTodoSyncOnceInner().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * 在主窗口启动后台自动同步桥（幂等：重复调用返回同一个清理函数）。
 * 触发源：Rust `todo-sync-tick`（30s）、`todo-sync-changed`（登录/开关变化后 2s）、
 * 本地 `maltese-todos-updated` / `storage` 变化防抖 3s、窗口 focus（间隔 >20s）。
 */
export function startTodoSyncBridge(): () => void {
  if (!isCurrentMainWindow()) {
    return () => undefined;
  }
  if (bridgeCleanup) return bridgeCleanup;

  let disposed = false;
  let debounceTimer: number | null = null;
  let enabled = false;
  let loggedIn = false;
  let lastRunAtMs = 0;
  const unlisteners: UnlistenFn[] = [];

  const schedule = (delayMs: number) => {
    if (disposed || !enabled || !loggedIn) return;
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      if (disposed) return;
      lastRunAtMs = Date.now();
      void runTodoSyncNow().catch(() => undefined);
    }, delayMs);
  };

  const onDomStorage = (event: StorageEvent) => {
    if (event.key === TODOS_STORAGE_KEY) schedule(3_000);
  };
  const onTodosUpdated = () => {
    if (applyingLocal) return;
    schedule(3_000);
  };
  const onFocus = () => {
    if (Date.now() - lastRunAtMs > 20_000) schedule(1_000);
  };

  window.addEventListener("storage", onDomStorage);
  window.addEventListener(LOCAL_TODOS_EVENT, onTodosUpdated);
  window.addEventListener("focus", onFocus);

  void (async () => {
    try {
      const initial = await invoke<TodoSyncStatus>("todo_sync_status");
      enabled = initial.enabled;
      loggedIn = initial.loggedIn;
    } catch {
      // 首次启动读取失败忽略，后续事件会更新。
    }
    if (disposed) return;

    unlisteners.push(
      await listen("todo-sync-tick", () => {
        lastRunAtMs = Date.now();
        void runTodoSyncNow().catch(() => undefined);
      }),
    );
    unlisteners.push(
      await listen<TodoSyncStatus>("todo-sync-changed", (event) => {
        const wasLoggedIn = loggedIn;
        enabled = event.payload.enabled;
        loggedIn = event.payload.loggedIn;
        if (enabled && loggedIn && !wasLoggedIn) schedule(800);
      }),
    );

    if (disposed) {
      while (unlisteners.length > 0) unlisteners.pop()?.();
      return;
    }
    // 应用启动时若上次已开启且已登录，延迟 4s 自动跑一轮。
    schedule(4_000);
    // 若聊天桥在后台处于开启状态，预先注入一次本机模型配置（纯内存）。
    void syncChatRelayModelConfig();
  })();

  bridgeCleanup = () => {
    disposed = true;
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    window.removeEventListener("storage", onDomStorage);
    window.removeEventListener(LOCAL_TODOS_EVENT, onTodosUpdated);
    window.removeEventListener("focus", onFocus);
    while (unlisteners.length > 0) unlisteners.pop()?.();
    bridgeCleanup = null;
  };
  return bridgeCleanup;
}

let bridgeCleanup: (() => void) | null = null;

// T-70：随模块加载在主窗口自启幂等桥（非 Tauri 或非 main 窗口在 isCurrentMainWindow 处直接返回空清理函数）。
startTodoSyncBridge();
