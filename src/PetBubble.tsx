import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { applyFontVariables } from "./fontSettings";
import { PAGE_LABELS } from "./assistantSupport";
import { bubbleShowsVideoLink } from "./petBubblePages.ts";
import "./PetBubble.css";

type BubbleAction = {
  kind: string;
  id?: string;
  label?: string;
  style?: "primary" | "secondary";
  payload?: Record<string, unknown>;
};

type BubblePayload = {
  mode: "hover" | "cloud" | "menu";
  title?: string | null;
  body?: string | null;
  ttlMs?: number | null;
  image?: string | null;
  bubbleKind?: "pet" | "system" | null;
  todoTitle?: string | null;
  currentPage?: string | null;
  currentPageLabel?: string | null;
  /** 当前主 Tab 栏里可见的 page id；为空/未传时按旧口径全部显示。 */
  availablePages?: string[] | null;
  /** 当前已加入主 Tab 栏的插件页签（标签来自 tabs）。 */
  pluginPages?: { id: string; label: string }[] | null;
  side?: "left" | "right" | null;
  requestId?: number | null;
  action?: BubbleAction | null;
  /** T-62：确认/取消按钮（PetBubble 直接调用对应命令，不经过主窗口业务状态）。 */
  actions?: BubbleAction[] | null;
  /** T-62：绝对过期时间（epoch ms），优先于 ttlMs，避免确认气泡被默认时长提前收掉。 */
  expiresAt?: number | null;
};

type VideoCommentDecisionResult = {
  accepted?: boolean;
  reason?: string | null;
};

type MediaSummary = {
  playbackStatus?: string;
  title?: string | null;
  artist?: string | null;
};

const TODOS_KEY = "focusd-island-todos";

// P2-2：内置快捷入口的唯一来源是当前可见 tabs；这里只提供文案/顺序，
// 是否渲染由 payload.availablePages 决定，不能再假设页面一定存在。
const BUILTIN_LINKS = [
  { page: "todo", label: "待办" },
  { page: "music", label: "音乐" },
  { page: "clipboard", label: "剪贴板" },
  { page: "chat", label: "聊天" },
  { page: "qq", label: "消息" },
  { page: "assistant", label: "快捷" },
] as const;

// 小狗侧边的气泡窗口：hover 时浮出互动面板，收到消息/动作时浮出云朵文字框。
export default function PetBubble() {
  const [payload, setPayload] = useState<BubblePayload | null>(null);
  const [todoLeft, setTodoLeft] = useState<number | null>(null);
  const [nowPlaying, setNowPlaying] = useState<string | null>(null);
  const [side, setSide] = useState<"left" | "right" | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const actionBusyRef = useRef(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const hideTimer = useRef<number | null>(null);
  const cloudRef = useRef<HTMLDivElement | null>(null);

  // 云朵文字长度不固定，固定 224px 的窗口会把内容截断：
  // 用 ResizeObserver 持续量内容高度（scrollHeight 不受弹出动画的 transform 影响），
  // 变化时让原生窗口跟着长高。只用一次 rAF 会在字体/换行没稳定时量小。
  useEffect(() => {
    if (!isTauri() || payload?.mode !== "cloud") {
      return;
    }
    const element = cloudRef.current;
    if (!element) return;
    let lastHeight = 0;
    let handshake: number | null =
      typeof payload?.requestId === "number" ? payload.requestId : null;
    const apply = () => {
      const height = Math.ceil(element.scrollHeight + 28);
      if (Math.abs(height - lastHeight) < 2) return;
      lastHeight = height;
      // T25-2：第一条消息先告诉原生真实高度，原生只落位一次再 show；
      // 原生已超时（返回 false）时再用 resize 兜底，避免气泡停在错误高度。
      if (handshake !== null) {
        const requestId = handshake;
        handshake = null;
        void invoke<boolean>("pet_bubble_ready", { requestId, height })
          .then((accepted) => {
            if (!accepted) {
              void invoke("resize_pet_bubble", { width: 300, height }).catch(() => undefined);
            }
          })
          .catch(() => {
            void invoke("resize_pet_bubble", { width: 300, height }).catch(() => undefined);
          });
        return;
      }
      void invoke("resize_pet_bubble", { width: 300, height }).catch(() => undefined);
    };
    const frame = window.requestAnimationFrame(apply);
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [payload]);

  const reportHover = useCallback((hovered: boolean) => {
    void emit("maltese-bubble-hover", { hovered });
  }, []);

  const applyPayload = useCallback((next: BubblePayload | null) => {
      if (!next) {
        return;
      }
      setPayload(next);
      setSide(next.side ?? null);
      setActionBusy(false);
      actionBusyRef.current = false;
      setActionNotice(null);
      try {
        const color = window.localStorage.getItem("maltese-bubble-color");
        if (color) {
          document.documentElement.style.setProperty("--pet-bubble-text", color);
        }
      } catch {
        // 忽略读取失败
      }
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
      if (next.mode === "cloud") {
        // 云朵气泡按设置时长自动收起；确认气泡按 expiresAt 截止，避免被默认 6s 提前收掉。
        let ttl = typeof next.ttlMs === "number" && next.ttlMs > 0 ? next.ttlMs : 6000;
        if (typeof next.expiresAt === "number" && Number.isFinite(next.expiresAt)) {
          ttl = Math.max(1_000, next.expiresAt - Date.now());
        }
        hideTimer.current = window.setTimeout(() => {
          void invoke("hide_pet_bubble").catch(() => undefined);
        }, ttl);
        return;
      }
      // hover 面板：拉取状态摘要。
      try {
        const raw = window.localStorage.getItem(TODOS_KEY);
        const todos = raw ? (JSON.parse(raw) as Array<{ completed?: boolean }>) : [];
        setTodoLeft(todos.filter((todo) => !todo.completed).length);
      } catch {
        setTodoLeft(null);
      }
      void invoke<MediaSummary>("get_media_state", { target: null })
        .then((state) => {
          if (state.playbackStatus === "playing") {
            setNowPlaying([state.title, state.artist].filter(Boolean).join(" - ") || null);
          } else {
            setNowPlaying(null);
          }
        })
        .catch(() => setNowPlaying(null));
  }, []);

  useEffect(() => {
    const applyStyleVars = () => {
      try {
        const color = window.localStorage.getItem("maltese-bubble-color");
        if (color) {
          document.documentElement.style.setProperty("--pet-bubble-text", color);
        }
        const rawSettings = window.localStorage.getItem("focusd-island-settings");
        if (rawSettings) {
          const parsed = JSON.parse(rawSettings) as { appFont?: string; petFont?: string };
          applyFontVariables(parsed.appFont, parsed.petFont);
        }
      } catch {
        // 忽略读取失败
      }
    };
    applyStyleVars();
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === "maltese-bubble-color" || event.key === "focusd-island-settings") {
        applyStyleVars();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    // 先补取一次缓存内容，避免气泡窗口冷启动时丢掉早到的事件。
    void invoke<BubblePayload | null>("get_pet_bubble_payload")
      .then((cached) => {
        if (!disposed) applyPayload(cached);
      })
      .catch(() => undefined);
    void listen<BubblePayload>("pet-bubble-content", (event) => {
      if (disposed) {
        return;
      }
      applyPayload(event.payload);
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      unlisten?.();
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    };
  }, [applyPayload]);

  // T25-2：原生在最终落位后可能把气泡翻到另一侧，这里同步尾巴方向。
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ side?: "left" | "right" | null }>("pet-bubble-side", (event) => {
      if (disposed) return;
      setSide(event.payload.side ?? null);
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const petAction = (action: string) => {
    void emit("maltese-pet-action", { action });
    void invoke("hide_pet_bubble").catch(() => undefined);
  };
  const cloudActions = payload?.mode === "cloud" && Array.isArray(payload.actions)
    ? payload.actions.filter((item) => item && item.kind === "decide-video-comment" && typeof item.label === "string").slice(0, 2)
    : [];
  const decideVideoComment = async (action: BubbleAction) => {
    if (actionBusyRef.current) return;
    const proposalId = typeof action.payload?.proposalId === "string" ? action.payload.proposalId : "";
    const approve = action.payload?.approve === true;
    if (!proposalId) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    let result: VideoCommentDecisionResult = { accepted: false, reason: "invoke-failed" };
    try {
      result = await invoke<VideoCommentDecisionResult>("decide_video_comment", { proposalId, approve });
    } catch {
      result = { accepted: false, reason: "invoke-failed" };
    }
    // 主窗口据此同步状态机（approve 才提交；cancel/expired 绝不提交）。
    void emit("maltese-video-comment-decision", {
      proposalId,
      approve,
      accepted: result?.accepted === true,
      reason: typeof result?.reason === "string" ? result.reason : null,
    });
    if (!result?.accepted) {
      setActionNotice(typeof result?.reason === "string" && result.reason ? "已处理过啦" : "这条提案已失效");
    }
    // 不在气泡窗口自行 hide：由主窗口收到 decision 事件后同步状态机并静默收起，
    // 避免 native-close 的 onDismiss 抢在 approve 之前把提案误判为取消。
  };
  const availablePages = payload?.availablePages;
  const visiblePages = Array.isArray(availablePages) ? new Set(availablePages) : null;
  const isPageVisible = (page: string) => visiblePages === null || visiblePages.has(page);
  const pluginPages = payload?.pluginPages ?? [];
  // P1-8：视频插件被停用/卸载时主窗口不再下发独立窗口标记，气泡彻底不渲染死按钮；
  // availablePages 未传（旧 payload）时沿用默认显示，保持向后兼容。
  const showVideoLink = bubbleShowsVideoLink(payload?.availablePages, pluginPages);
  const openPage = (page: string) => {
    // 过滤为主、守卫兜底：隐藏的内置页/插件页不能再发无效事件（layout 是瞬态页例外）。
    if (page !== "layout" && !isPageVisible(page)) return;
    void emit("maltese-open-page", { page });
    void invoke("hide_pet_bubble").catch(() => undefined);
  };
  const orcaAction = payload?.mode === "cloud" && payload.action?.kind === "orca" ? payload.action : null;
  const openOrcaMessage = () => {
    if (!orcaAction) return;
    const payload = orcaAction.payload ?? {};
    const botName = typeof payload.botName === "string" ? payload.botName : "";
    const chatId = typeof payload.chatId === "string" ? payload.chatId : "";
    // 气泡窗口直接执行打开动作，避免只依赖跨窗口事件；事件只负责主窗口记已读。
    if (botName && chatId) {
      void invoke("orca_open_chat", { botName, chatId }).catch(() => {
        void invoke("orca_open").catch(() => undefined);
      });
    } else {
      void invoke("orca_open").catch(() => undefined);
    }
    void emitTo("main", "maltese-orca-bubble-click", payload);
    void invoke("hide_pet_bubble").catch(() => undefined);
  };
  const sideClass = (side ?? payload?.side) === "left" ? " pet-cloud--side-left" : "";
  const activePageLabel = payload?.currentPageLabel
    ?? (payload?.currentPage && PAGE_LABELS[payload.currentPage])
    ?? "当前标签";

  return (
    <div
      className="pet-bubble-stage"
      onMouseEnter={() => reportHover(true)}
      onMouseLeave={() => reportHover(false)}
    >
      {payload?.mode === "menu" ? (
        <div className={`pet-cloud pet-bubble-menu${sideClass}`} role="menu">
          <button
            type="button"
            onClick={() => {
              void invoke("open_settings_window", { source: "pet-bubble" }).catch(() => openPage("layout"));
              void invoke("hide_pet_bubble").catch(() => undefined);
            }}
          >
            配置桌宠
          </button>
          {isPageVisible("assistant") && (
            <button type="button" onClick={() => openPage("assistant")}>快捷入口</button>
          )}
          <button
            type="button"
            onClick={() => {
              // 让主窗口把「当前标签」固定到桌面（主窗口才知道当前是哪一页）。
              void emit("maltese-pin-current-page");
              void invoke("hide_pet_bubble").catch(() => undefined);
            }}
          >
            📌 固定当前标签到桌面
          </button>
          <button type="button" onClick={() => petAction("sleeping")}>让小狗睡觉</button>
          <button
            type="button"
            onClick={() => {
              void emit("maltese-pet-hide");
            }}
          >
            隐藏到托盘
          </button>
        </div>
      ) : payload?.mode === "cloud" ? (
        <div
          className={`pet-cloud pet-bubble-cloud${payload.bubbleKind === "pet" ? " pet-bubble-cloud--pet" : " pet-bubble-cloud--system"}${orcaAction ? " pet-bubble-cloud--clickable" : ""}${sideClass}`}
          data-bubble-kind={payload.bubbleKind ?? "system"}
          role={orcaAction ? "button" : "status"}
          tabIndex={orcaAction ? 0 : undefined}
          title={orcaAction ? "点击打开 Orca 消息" : undefined}
          aria-label={orcaAction ? "打开 Orca 消息" : undefined}
          onClick={orcaAction ? openOrcaMessage : undefined}
          onKeyDown={
            orcaAction
              ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openOrcaMessage();
                  }
                }
              : undefined
          }
          ref={cloudRef}
        >
          {payload.title && <strong className="pet-bubble-cloud__title">{payload.title}</strong>}
          {payload.image && <img className="pet-bubble-cloud__image" src={payload.image} alt="" draggable={false} />}
          {payload.body && <p className="pet-bubble-cloud__body">{payload.body}</p>}
          {cloudActions.length > 0 && (
            <div className="pet-bubble-cloud__actions" role="group" aria-label="视频评论确认">
              {cloudActions.map((action) => (
                <button
                  key={action.id ?? `${action.kind}-${action.label}`}
                  type="button"
                  disabled={actionBusy}
                  className={`pet-bubble-cloud__action pet-bubble-cloud__action--${action.style === "primary" ? "primary" : "secondary"}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    void decideVideoComment(action);
                  }}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
          {actionNotice && <span className="pet-bubble-cloud__hint" role="status">{actionNotice}</span>}
          {orcaAction && <span className="pet-bubble-cloud__hint">点击打开</span>}
          <span className="pet-cloud__tail pet-cloud__tail--1" aria-hidden="true" />
          <span className="pet-cloud__tail pet-cloud__tail--2" aria-hidden="true" />
        </div>
      ) : (
        <div className={`pet-cloud pet-bubble-panel${sideClass}`}>
          <div className="pet-bubble-panel__scroll">
            <div className="pet-bubble-panel__actions" aria-label="和小狗互动">
              {([
                ["pet", "🐾 摸头"],
                ["chin", "😌 挠下巴"],
                ["pickup", "🤗 抱抱"],
                ["spin", "🌀 转圈"],
                ["play", "🎾 陪玩"],
                ["hide", "🙈 躲猫猫"],
                ["chase", "🏃 追球"],
                ["eating", "🍖 喂食"],
                ["sleeping", "😴 睡觉"],
                ["angry", "😤 生气"],
                ["cry", "😭 委屈"],
                ["love", "💗 比心"],
                ["ride", "🚴 兜风"],
                ["bath", "🛁 泡澡"],
                ["costume", "🎭 装扮"],
              ] as const).map(([action, label]) => (
                <button key={action} type="button" onClick={() => petAction(action)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="pet-bubble-panel__status">
              <span className="pet-bubble-panel__active-todo">
                📌 正在做：{payload?.todoTitle ?? "还没有开始待办"}
              </span>
              {todoLeft !== null && <span>📋 待办还剩 {todoLeft} 个</span>}
              {nowPlaying && <span>🎵 正在播放：{nowPlaying}</span>}
            </div>
            <div className="pet-bubble-panel__links" aria-label="快捷操作">
              {BUILTIN_LINKS.filter((link) => isPageVisible(link.page)).map((link) => (
                <button key={link.page} type="button" onClick={() => openPage(link.page)}>
                  {link.label}
                </button>
              ))}
              {showVideoLink && (
                <button
                  type="button"
                  onClick={() => {
                    // 视频未加入主 Tab 时，快捷入口仍按插件卡片的「打开」走独立窗口。
                    void invoke("open_plugin_window", { id: "video-automation" }).catch(() => undefined);
                    void invoke("hide_pet_bubble").catch(() => undefined);
                  }}
                >
                  看视频
                </button>
              )}
              {pluginPages.map((link) => (
                <button key={link.id} type="button" onClick={() => openPage(link.id)}>
                  {link.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="pet-bubble-panel__pin"
              title="把这个标签页固定在桌面上，随时能看"
              onClick={() => {
                void emit("maltese-pin-current-page");
                void invoke("hide_pet_bubble").catch(() => undefined);
              }}
            >
              📌 固定「{activePageLabel}」到桌面
            </button>
            <button
              type="button"
              className="pet-bubble-panel__sleep"
              onClick={() => petAction("sleeping")}
            >
              让小狗睡觉
            </button>
          </div>
          <span className="pet-cloud__tail pet-cloud__tail--1" aria-hidden="true" />
          <span className="pet-cloud__tail pet-cloud__tail--2" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
