// T-43：豆包 CLI 的全局状态源（前端唯一真相）。
//
// 负责四件事：
// 1. 探测结果缓存：前端 60 秒内不重复 invoke（Rust 侧还有一层 60 秒缓存）；
// 2. 跨 WebView 同步：监听 Rust `maltese-doubao-cli-status` 事件（安装/登录/重查后同步）；
// 3. 登录轮询：`startDoubaoLogin()` 后每 2 秒串行 `refresh(true)`，最长 180 秒，
//    成功即刷新状态、无需重启；超时停止且按钮恢复；
// 4. 不泄露凭据：只保存 `installed/path/version/loggedIn/message`，不保留 `auth status` 原文。
//
// 纯逻辑放在可注入的 controller 里，node 单测可以直接跑；React hook 只做订阅。

import { useEffect, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DoubaoAuthState, DoubaoCliInfo, DoubaoLoginStart } from "./petChatTypes";

export const DOUBAO_CLI_STATUS_EVENT = "maltese-doubao-cli-status";
/** 2.0.9.1：登录控制台 5 秒内非 0 退出（2.36.2 二维码无法交互显示）时 Rust emit。 */
export const DOUBAO_CLI_LOGIN_EXIT_EVENT = "maltese-doubao-cli-login-exit";
export const DOUBAO_LOGIN_EARLY_EXIT_MS = 5_000;
/** D4：固定安装命令；安装按钮只复制/打开官方页，绝不自动执行。 */
export const DOUBAO_INSTALL_COMMAND = "npm install -g @bytedance/doubao-cli";
/** 官方 npm 包页（固定来源，不访问第三方镜像）。 */
export const DOUBAO_NPM_URL = "https://www.npmjs.com/package/@bytedance/doubao-cli";
/** 企业账号/存储故障的手册指引（只打开文档，不自动执行 `doubao logout`）。 */
export const DOUBAO_MANUAL_URL = "https://github.com/maolouis/Maltese/blob/release/docs/user-manual.md";
/** 后端未给出 fixCommand 时的兜底：只复制，不自动执行。 */
export const DOUBAO_FIX_COMMAND =
  'icacls "%LOCALAPPDATA%\\doubao_cli\\doubao-cli-pc-login" /reset /T /C && ' +
  'icacls "%LOCALAPPDATA%\\doubao_cli\\doubao-cli-pc-login-display" /reset /T /C';
export const DOUBAO_LOGIN_POLL_MS = 2_000;
export const DOUBAO_LOGIN_TIMEOUT_MS = 180_000;
export const DOUBAO_CLI_CACHE_MS = 60_000;

/** 老 payload / 单测假数据没有 authState 时，按 loggedIn 推导，避免误判。 */
export function doubaoAuthState(info: DoubaoCliInfo | null | undefined): DoubaoAuthState {
  if (!info || info.installed === false) return "unknown";
  if (info.authState) return info.authState;
  if (info.loggedIn === true) return "loggedIn";
  if (info.loggedIn === false) return "loginRequired";
  return "unknown";
}

export type DoubaoLoginPhase = "idle" | "waiting" | "success" | "timeout" | "error";

export type DoubaoLoginExitEvent = {
  code?: number | null;
  elapsedMs?: number | null;
};

export type DoubaoLoginState = {
  phase: DoubaoLoginPhase;
  startedAt: number | null;
  message: string | null;
};

export type DoubaoCliStatusState = {
  info: DoubaoCliInfo | null;
  loading: boolean;
  error: string | null;
  lastCheckedAt: number;
  login: DoubaoLoginState;
};

export type DoubaoLoginStartResult = DoubaoLoginStart & { token: number };

export type DoubaoCliStatusControllerOptions = {
  /** 注入探测实现（单测用）；默认走 `doubao_cli_probe(force)`。 */
  probe?: (force: boolean) => Promise<DoubaoCliInfo>;
  /** 注入登录实现（单测用）；默认走 `doubao_cli_login`。 */
  login?: () => Promise<DoubaoLoginStart>;
  now?: () => number;
  cacheMs?: number;
  pollMs?: number;
  timeoutMs?: number;
  seed?: DoubaoCliInfo | null;
};

const INITIAL: DoubaoCliStatusState = {
  info: null,
  loading: false,
  error: null,
  lastCheckedAt: 0,
  login: { phase: "idle", startedAt: null, message: null },
};

export function createDoubaoCliStatusController(options: DoubaoCliStatusControllerOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const cacheMs = options.cacheMs ?? DOUBAO_CLI_CACHE_MS;
  const pollMs = options.pollMs ?? DOUBAO_LOGIN_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DOUBAO_LOGIN_TIMEOUT_MS;
  const probe =
    options.probe ?? ((force: boolean) => invoke<DoubaoCliInfo>("doubao_cli_probe", { force }));
  const login = options.login ?? (() => invoke<DoubaoLoginStart>("doubao_cli_login"));

  let state: DoubaoCliStatusState = {
    ...INITIAL,
    info: options.seed ?? null,
    lastCheckedAt: options.seed ? now() : 0,
  };
  const listeners = new Set<() => void>();
  let inflight: Promise<DoubaoCliInfo | null> | null = null;
  let loginToken = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let wakePoll: (() => void) | null = null;

  function publish(patch: Partial<DoubaoCliStatusState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getState(): DoubaoCliStatusState {
    return state;
  }

  /** 跨窗口事件（Rust emit）写入：视同一次成功探测，清 error。 */
  function absorb(info: DoubaoCliInfo) {
    publish({ info, loading: false, error: null, lastCheckedAt: now() });
  }

  /**
   * 探测一次。`force=false` 命中 60 秒缓存；`force=true` 绕过缓存。
   * 同一控制器内串行：已有探测在跑时，非 force 直接复用结果；
   * force 会等当前探测结束后再跑一次（登录轮询需要拿到最新状态）。
   * 失败保留上一次 `info`，只写 `error`；聊天页据此「未知态不阻塞发送」。
   */
  async function refresh(force = false): Promise<DoubaoCliInfo | null> {
    if (!force && state.info && now() - state.lastCheckedAt < cacheMs) return state.info;
    if (inflight) {
      await inflight;
      if (!force) return state.info;
    }
    if (inflight) return state.info;
    publish({ loading: true });
    const task = (async () => {
      try {
        const info = await probe(force);
        publish({ info, loading: false, error: null, lastCheckedAt: now() });
        return info;
      } catch (error) {
        publish({ loading: false, error: String(error) });
        return state.info;
      } finally {
        inflight = null;
      }
    })();
    inflight = task;
    return task;
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      wakePoll = resolve;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        wakePoll = null;
        resolve();
      }, ms);
    });
  }

  async function pollLogin(token: number) {
    const startedAt = now();
    while (loginToken === token) {
      const info = await refresh(true);
      if (loginToken !== token) return;
      if (info?.loggedIn === true) {
        publish({
          login: { phase: "success", startedAt, message: "已登录，可以重试。" },
        });
        return;
      }
      if (now() - startedAt >= timeoutMs) {
        publish({
          login: {
            phase: "timeout",
            startedAt,
            message: "没有检测到登录，可重试或改用 DSH。",
          },
        });
        return;
      }
      await delay(pollMs);
    }
  }

  /**
   * 启动登录：固定 `doubao_cli_login`（Rust 侧新控制台 + 固定 login 参数）。
   * 已经等待扫码时不会重复启动；Rust 也会拦重复弹窗。
   * 关键：在 `await login()` 之前先进入 waiting，快退事件到达时不会因 phase=idle 被丢；
   * 事件会把 loginToken 前移，login resolve 后据此跳过 180 秒轮询。
   */
  async function startLogin(): Promise<DoubaoLoginStartResult> {
    if (state.login.phase === "waiting") {
      return {
        started: false,
        message: state.login.message ?? "登录窗口已经打开：请扫码。",
        token: loginToken,
      };
    }
    const token = ++loginToken;
    const startedAt = now();
    publish({
      login: { phase: "waiting", startedAt, message: "正在打开登录控制台…" },
    });
    let result: DoubaoLoginStart;
    try {
      result = await login();
    } catch (error) {
      // 早退事件已经落地 error 时保留详细文案；取消/换代也不让旧请求覆盖新状态。
      if (loginToken === token) {
        publish({ login: { phase: "error", startedAt, message: String(error) } });
      }
      throw error;
    }
    // 早退（或取消）会先推进 token：不覆盖 error，也不启动轮询。
    if (loginToken !== token) {
      return { ...result, token };
    }
    publish({
      login: { phase: "waiting", startedAt, message: result.message },
    });
    void pollLogin(token);
    return { ...result, token };
  }

  /** 停止当前轮询定时器并唤醒等待中的循环。 */
  function stopPoll() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const wake = wakePoll;
    wakePoll = null;
    if (wake) wake();
  }

  /** 取消轮询：传 token 时只取消自己发起的那一次（组件卸载用）。 */
  function cancelLogin(token?: number) {
    if (token !== undefined && token !== loginToken) return;
    loginToken += 1;
    stopPoll();
    if (state.login.phase === "waiting" || state.login.phase === "error") {
      publish({ login: { phase: "idle", startedAt: null, message: null } });
    }
  }

  /**
   * 2.0.9.1：登录控制台 5 秒内非 0 退出（2.36.2 二维码无法交互显示）。
   * 立刻停止 180 秒轮询并给出升级/终端 `--qr=png` 的下一步，不再空等。
   */
  function handleLoginExit(payload: DoubaoLoginExitEvent): boolean {
    if (state.login.phase !== "waiting") return false;
    const code = payload.code;
    if (code === undefined || code === null || code === 0) return false;
    const elapsed = typeof payload.elapsedMs === "number" ? payload.elapsedMs : 0;
    if (elapsed > DOUBAO_LOGIN_EARLY_EXIT_MS) return false;
    loginToken += 1;
    stopPoll();
    publish({
      login: {
        phase: "error",
        startedAt: state.login.startedAt,
        message:
          `登录窗口已退出（code ${code}）：CLI 2.36 可能不支持当前终端显示二维码，` +
          "建议升级到 2.38 以上，或在终端执行 doubao login --qr=png。",
      },
    });
    return true;
  }

  return { subscribe, getState, refresh, absorb, startLogin, cancelLogin, handleLoginExit };
}

export type DoubaoCliStatusController = ReturnType<typeof createDoubaoCliStatusController>;

/** 默认控制器：桌面应用里走真实 Tauri 命令。 */
export const doubaoCliStatus: DoubaoCliStatusController = createDoubaoCliStatusController();

let nativeStatusListener: Promise<void> | null = null;
let nativeLoginExitListener: Promise<void> | null = null;

/** 两路监听各自追踪 Promise，互不影响；失败只重置自己，下一次调用可重试。 */
function ensureNativeListener(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!nativeStatusListener) {
    nativeStatusListener = listen<DoubaoCliInfo>(DOUBAO_CLI_STATUS_EVENT, (event) => {
      const payload = event.payload;
      if (payload && typeof payload.installed === "boolean") {
        doubaoCliStatus.absorb(payload);
      }
    })
      .then(() => undefined)
      .catch(() => {
        nativeStatusListener = null;
      });
  }
  // 2.0.9.1：登录控制台早退 → 立即把 waiting 转成 error，不再空等 180 秒。
  if (!nativeLoginExitListener) {
    nativeLoginExitListener = listen<DoubaoLoginExitEvent>(
      DOUBAO_CLI_LOGIN_EXIT_EVENT,
      (event) => {
        if (event.payload) doubaoCliStatus.handleLoginExit(event.payload);
      },
    )
      .then(() => undefined)
      .catch(() => {
        nativeLoginExitListener = null;
      });
  }
  return Promise.all([nativeStatusListener, nativeLoginExitListener]).then(() => undefined);
}

/** 强制/缓存探测；非 Tauri 返回当前快照（不调用命令）。 */
export function refreshDoubaoCliStatus(force = false): Promise<DoubaoCliInfo | null> {
  void ensureNativeListener();
  if (!isTauri()) return Promise.resolve(doubaoCliStatus.getState().info);
  return doubaoCliStatus.refresh(force);
}

let warmStarted = false;

/** 启动后空闲时静默探测一次：requestIdleCallback 优先，没有就 2 秒兜底，不阻塞首屏。 */
export function warmDoubaoCliStatus() {
  if (warmStarted || !isTauri()) return;
  warmStarted = true;
  const run = () => {
    void refreshDoubaoCliStatus(false);
  };
  const idle = (window as Window & {
    requestIdleCallback?: (callback: () => void, opts?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (typeof idle === "function") idle(run, { timeout: 3_000 });
  else window.setTimeout(run, 2_000);
}

/** 组件挂载时触发一次静默探测；App 只调用这个 hook，不直接写 useEffect。 */
export function useWarmDoubaoCliStatus() {
  useEffect(() => {
    warmDoubaoCliStatus();
  }, []);
}

/** D5：启动外部控制台登录并进入 2 秒串行轮询（最长 180 秒）。 */
export async function startDoubaoLogin(): Promise<DoubaoLoginStartResult> {
  if (!isTauri()) {
    throw new Error("只有在桌面应用里才能启动豆包 CLI 登录。");
  }
  // 先等两路事件监听注册完成，再 invoke；避免冷启动首次登录漏掉快退事件。
  await ensureNativeListener();
  return doubaoCliStatus.startLogin();
}

export function cancelDoubaoLogin(token?: number) {
  doubaoCliStatus.cancelLogin(token);
}

/** 发送前预检用的同步快照（不触发渲染）。 */
export function doubaoCliSnapshot(): DoubaoCliStatusState {
  return doubaoCliStatus.getState();
}

/** 设置页 / 聊天错误区共用：状态变化自动重渲染。 */
export function useDoubaoCliStatus(): DoubaoCliStatusState {
  return useSyncExternalStore(
    doubaoCliStatus.subscribe,
    doubaoCliStatus.getState,
    doubaoCliStatus.getState,
  );
}
