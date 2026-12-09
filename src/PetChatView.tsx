import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ClipboardCopy,
  Copy,
  Download,
  ExternalLink,
  Hand,
  ImagePlus,
  LoaderCircle,
  LogIn,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  ShieldAlert,
  Square,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { ChatReasoning } from "./ChatReasoning";
import { ChatText } from "./ChatText";
import { LocalChatSettings } from "./LocalChatSettings";
import { PetSkillsSettings } from "./PetSkillsSettings";
import { PetModelControls } from "./petChatModelControls";
import { PetPersonaControl } from "./petChatPersonaControl";
import { PetStateBar } from "./PetStateBar";
import type { Translations } from "./i18n";
import type { LocalChatConfig } from "./localChat";
import type { ChatErrorAction } from "./chatGuard";
import {
  DOUBAO_FIX_COMMAND,
  DOUBAO_INSTALL_COMMAND,
  DOUBAO_MANUAL_URL,
  DOUBAO_NPM_URL,
  cancelDoubaoLogin,
  refreshDoubaoCliStatus,
  startDoubaoLogin,
  useDoubaoCliStatus,
} from "./doubaoCliStatus";
import { stickerDisplayWidth, stickerOfMessage, type StickerId } from "./chatSticker";
import type { ChatMessage } from "./petChatTypes";
import { chatThinkingText } from "./petChatThinkingPhase";

type Attachment = { send: string; thumb: string };

type PetChatViewProps = {
  t: Translations;
  avatarSrc: string;
  avatarName: string;
  busy: boolean;
  chatConfig: LocalChatConfig;
  agentEnabled: boolean;
  setAgentEnabled: Dispatch<SetStateAction<boolean>>;
  showSkills: boolean;
  setShowSkills: Dispatch<SetStateAction<boolean>>;
  showModelSettings: boolean;
  setShowModelSettings: Dispatch<SetStateAction<boolean>>;
  messages: ChatMessage[];
  clear: () => void;
  thinkingOn: boolean;
  waitSeconds: number;
  lastDeltaAt: number | null;
  toolActive: boolean;
  showThinking: boolean;
  listRef: RefObject<HTMLDivElement | null>;
  stickerUrl: (id: StickerId | null | undefined) => string | null;
  stickerWidth: number;
  setStickerWidth: Dispatch<SetStateAction<number>>;
  setStickerPreview: Dispatch<SetStateAction<string | null>>;
  streamingReasoning: string;
  streamingReply: string;
  modelLoading: boolean;
  sendQueue: string[];
  queueing: boolean;
  stopGeneration: () => void;
  stateNotices: string[];
  error: string | null;
  /** T-43（D7）：错误区可点击的下一步；null 时只显示文字与重试。 */
  errorAction: ChatErrorAction | null;
  onSwitchBackend: (backend: "dsh" | "local") => void;
  failedPrompt: string | null;
  retryFailed: () => void;
  attachments: Attachment[];
  setAttachments: Dispatch<SetStateAction<Attachment[]>>;
  addImages: (files: File[]) => Promise<void>;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  send: (overrideText?: string) => Promise<void>;
  stickerPreview: string | null;
};

export function PetChatView({
  t,
  avatarSrc,
  avatarName,
  busy,
  chatConfig,
  agentEnabled,
  setAgentEnabled,
  showSkills,
  setShowSkills,
  showModelSettings,
  setShowModelSettings,
  messages,
  clear,
  thinkingOn,
  waitSeconds,
  lastDeltaAt,
  toolActive,
  showThinking,
  listRef,
  stickerUrl,
  stickerWidth,
  setStickerWidth,
  setStickerPreview,
  streamingReasoning,
  streamingReply,
  modelLoading,
  sendQueue,
  queueing,
  stopGeneration,
  stateNotices,
  error,
  errorAction,
  onSwitchBackend,
  failedPrompt,
  retryFailed,
  attachments,
  setAttachments,
  addImages,
  draft,
  setDraft,
  textareaRef,
  send,
  stickerPreview,
}: PetChatViewProps) {
  // T-43（D7）：错误区的安装 / 登录 / 重查动作；登录轮询状态来自共享 store。
  const cliStatus = useDoubaoCliStatus();
  const [copied, setCopied] = useState(false);
  const [fixCopied, setFixCopied] = useState(false);
  const [actionError, setActionError] = useState("");
  const [loginWaitSeconds, setLoginWaitSeconds] = useState(0);
  const loginTokenRef = useRef<number | null>(null);

  useEffect(() => {
    if (cliStatus.login.phase !== "waiting" || cliStatus.login.startedAt === null) {
      setLoginWaitSeconds(0);
      return;
    }
    const tick = () => {
      const startedAt = cliStatus.login.startedAt ?? Date.now();
      setLoginWaitSeconds(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [cliStatus.login.phase, cliStatus.login.startedAt]);

  // 只取消本组件发起的那一次轮询；别处仍在等待时不受影响。
  useEffect(
    () => () => {
      if (loginTokenRef.current !== null) cancelDoubaoLogin(loginTokenRef.current);
    },
    [],
  );

  const startCliLogin = async () => {
    setActionError("");
    try {
      const result = await startDoubaoLogin();
      loginTokenRef.current = result.token;
    } catch (error) {
      setActionError(String(error));
    }
  };

  const reopenCliLogin = async () => {
    if (loginTokenRef.current !== null) cancelDoubaoLogin(loginTokenRef.current);
    loginTokenRef.current = null;
    await startCliLogin();
  };

  const copyInstallCommand = async () => {
    setActionError("");
    try {
      await navigator.clipboard.writeText(DOUBAO_INSTALL_COMMAND);
    } catch {
      try {
        await invoke("set_clipboard_text", { text: DOUBAO_INSTALL_COMMAND });
      } catch {
        setActionError("复制失败：请手动复制安装命令。");
        return;
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2_000);
  };

  const copyFixCommand = async () => {
    setActionError("");
    const command = cliStatus.info?.fixCommand || DOUBAO_FIX_COMMAND;
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      try {
        await invoke("set_clipboard_text", { text: command });
      } catch {
        setActionError(t.chat.doubaoCliCopyFailed);
        return;
      }
    }
    setFixCopied(true);
    window.setTimeout(() => setFixCopied(false), 2_000);
  };

  const openManual = async () => {
    setActionError("");
    try {
      await openUrl(DOUBAO_MANUAL_URL);
    } catch {
      setActionError(t.chat.doubaoCliManualOpenFailed);
    }
  };

  const runErrorAction = () => {
    if (errorAction === "install-doubao") {
      setActionError("");
      void openUrl(DOUBAO_NPM_URL).catch(() =>
        setActionError("打不开 npm 页面：请检查默认浏览器。"),
      );
    } else if (errorAction === "login-doubao") {
      void startCliLogin();
    } else if (errorAction === "storage-doubao") {
      void copyFixCommand();
    } else if (errorAction === "enterprise-doubao") {
      void openManual();
    } else if (errorAction === "check-doubao") {
      setActionError("");
      void refreshDoubaoCliStatus(true);
    }
  };

  const waitingLogin = cliStatus.login.phase === "waiting";
  const errorActionLabel =
    errorAction === "install-doubao"
      ? t.chat.doubaoCliInstall
      : errorAction === "login-doubao"
        ? waitingLogin
          ? t.chat.doubaoCliLoginWaiting(loginWaitSeconds)
          : t.chat.doubaoCliLogin
        : errorAction === "storage-doubao"
          ? fixCopied
            ? t.chat.doubaoCliFixCopied
            : t.chat.doubaoCliCopyFix
          : errorAction === "enterprise-doubao"
            ? t.chat.doubaoCliEnterpriseSwitchAccount
            : t.chat.doubaoCliRecheck;

  const hasReply = streamingReply.trim().length > 0;
  const thinkingText = chatThinkingText({
    busy,
    hasReply,
    modelLoading,
    queueLength: sendQueue.length,
    queueing,
    toolActive,
    waitSeconds,
    lastDeltaAt,
    now: Date.now(),
    thinkingOn,
    thinkingFallback: t.chat.thinking,
    locale: t.localeTag,
  });
  const latestPermission = [...messages].reverse().find((item) => item.permissionMode)?.permissionMode;
  const showAutoPermission = chatConfig.backend === "doubao" && latestPermission === "Auto";

  return (

    <section className="pet-chat" aria-label={t.chat.title}>
      <header className="pet-chat__header">
        <div className="pet-chat__heading">
          <img
            className="pet-chat__avatar pet-chat__avatar--header"
            src={avatarSrc}
            alt={avatarName}
            title={avatarName}
            draggable={false}
          />
          <div>
            <strong>{t.chat.title}</strong>
            <small>
              {busy
                ? thinkingText
                : chatConfig.backend === "local"
                  ? t.chat.modelBadgeLocal(chatConfig.model)
                  : chatConfig.backend === "doubao"
                    ? t.chat.modelBadgeDoubao(chatConfig.doubaoModel)
                    : t.chat.hint}
            </small>
          </div>
        </div>
        <div className="pet-chat__header-actions">

          {/* 小狗人设：跟随当前形象 / 锁定某只 / 纯助手直答。 */}
          <PetPersonaControl />

          <button
            className={`pet-chat__model-toggle${agentEnabled ? " is-active" : ""}`}
            type="button"
            title={agentEnabled ? "动手模式：开（点一下关闭）" : "动手模式：关（点一下开启）"}
            aria-label="动手模式"
            aria-pressed={agentEnabled}
            onClick={() => {
              const nextValue = !agentEnabled;
              setAgentEnabled(nextValue);
              try {
                window.localStorage.setItem("maltese-agent-mode", nextValue ? "on" : "off");
              } catch {
                // 忽略
              }
            }}
          >
            <Hand size={15} strokeWidth={1.8} />
          </button>
          <button
            className={`pet-chat__model-toggle${showSkills ? " is-active" : ""}`}
            type="button"
            title="技能"
            aria-label="技能"
            aria-expanded={showSkills}
            onClick={() => setShowSkills((open) => !open)}
          >
            <Wrench size={15} strokeWidth={1.8} />
          </button>
          <button
            className={`pet-chat__model-toggle${showModelSettings ? " is-active" : ""}`}
            type="button"
            title={t.chat.modelSettings}
            aria-label={t.chat.modelSettings}
            aria-expanded={showModelSettings}
            onClick={() => setShowModelSettings((open) => !open)}
          >
            <Settings2 size={15} strokeWidth={1.8} />
          </button>
          <button
            className="icon-button"
            type="button"
            title={t.chat.clear}
            aria-label={t.chat.clear}
            disabled={busy || messages.length === 0}
            onClick={clear}
          >
            <Trash2 size={15} strokeWidth={1.8} />
          </button>
        </div>
      </header>

      {/* 豆包 CLI：模型与运行强度的快捷入口（其它后端不渲染）。 */}
      <PetModelControls />

      {/* 小狗状态条：一行紧凑显示体力/情绪/亲密/专注；无数据时整行不渲染。 */}
      <PetStateBar busy={busy} busyText={thinkingText} />

      {showAutoPermission && (
        <div className="pet-chat__permission-warn" role="alert">
          <ShieldAlert size={15} strokeWidth={2} />
          <span>{t.chat.doubaoAutoPermissionNotice}</span>
        </div>
      )}

      {showModelSettings && (
        <LocalChatSettings onClose={() => setShowModelSettings(false)} />
      )}
      {showSkills && (
        <div className="pet-chat__skills">
          <PetSkillsSettings />
        </div>
      )}

      <div className="pet-chat__list" ref={listRef} role="log" aria-live="polite">
        {messages.length === 0 && (
          <div className="pet-chat__empty">
            <img
              className="pet-chat__avatar pet-chat__avatar--empty"
              src={avatarSrc}
              alt={avatarName}
              draggable={false}
            />
            <p>{t.chat.empty}</p>
            <small>{t.chat.emptyHint}</small>
          </div>
        )}
        {messages.map((message) => (
          <div
            key={message.id}
            className={`pet-chat__row pet-chat__row--${message.role}`}
          >
            {message.role === "assistant" && (
              <img
                className="pet-chat__avatar"
                src={avatarSrc}
                alt={avatarName}
                title={avatarName}
                draggable={false}
              />
            )}
            <div
              className={`pet-chat__bubble pet-chat__bubble--${message.role}`}
            >
              {message.thumbnails && message.thumbnails.length > 0 && (
                <div className="pet-chat__thumbs">
                  {message.thumbnails.map((thumb, index) => (
                    <img key={index} src={thumb} alt={t.chat.imageAttached(index + 1)} />
                  ))}
                </div>
              )}
              {showThinking && message.reasoning ? (
                <ChatReasoning text={message.reasoning} />
              ) : null}
              {message.text && <ChatText text={message.text} />}
              {message.kind === "sticker" && !message.text ? null : null}
              {(() => {
                // 独立表情包消息或旧记录的内联字段都走同一套渲染。
                const url = stickerUrl(stickerOfMessage(message));
                return url ? (
                  <button
                    type="button"
                    className="pet-chat__sticker"
                    title="点一下放大"
                    aria-label="表情包，点击放大"
                    onClick={() => setStickerPreview(url)}
                  >
                    <img
                      src={url}
                      alt=""
                      loading="lazy"
                      style={{ width: `${stickerWidth}px`, height: `${stickerWidth}px` }}
                      onLoad={(event) => {
                        const natural = event.currentTarget.naturalWidth;
                        setStickerWidth(stickerDisplayWidth(natural, 360));
                      }}
                      onError={(event) => {
                        const box = event.currentTarget.closest(".pet-chat__sticker");
                        if (box instanceof HTMLElement) box.style.display = "none";
                      }}
                    />
                  </button>
                ) : null;
              })()}
              {message.toolNote ? (
                <small className="pet-chat__tool-note">{message.toolNote}</small>
              ) : null}
              <div className="pet-chat__meta">
                <time dateTime={new Date(message.at).toISOString()}>
                  {new Date(message.at).toLocaleTimeString(t.localeTag, {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
                <button
                  type="button"
                  className="pet-chat__copy"
                  title="复制这条消息"
                  aria-label="复制这条消息"
                  onClick={() => {
                    void (async () => {
                      try {
                        await navigator.clipboard.writeText(message.text);
                      } catch {
                        await invoke("set_clipboard_text", { text: message.text }).catch(() => undefined);
                      }
                    })();
                  }}
                >
                  <Copy size={11} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>
        ))}
        {busy && (streamingReasoning || streamingReply) && (
          <div className="pet-chat__row pet-chat__row--assistant">
            <img
              className="pet-chat__avatar"
              src={avatarSrc}
              alt={avatarName}
              title={avatarName}
              draggable={false}
            />
            <div className="pet-chat__bubble pet-chat__bubble--assistant">
              {showThinking && streamingReasoning ? (
                <ChatReasoning text={streamingReasoning} streaming />
              ) : null}
              {streamingReply ? <ChatText text={streamingReply} /> : null}
            </div>
          </div>
        )}
        {busy && (
          <div className="pet-chat__row pet-chat__row--assistant">
            <img
              className="pet-chat__avatar"
              src={avatarSrc}
              alt={avatarName}
              title={avatarName}
              draggable={false}
            />
            <div className="pet-chat__bubble pet-chat__bubble--assistant pet-chat__bubble--typing" role="status">
              <LoaderCircle size={15} className="pet-chat__spin" />
              <span>
                {thinkingText}
              </span>
              <button
                type="button"
                className="pet-chat__stop"
                title="停止生成"
                aria-label="停止生成"
                onClick={stopGeneration}
              >
                <Square size={11} strokeWidth={2.4} />
                停止
              </button>
            </div>
          </div>
        )}
        {/* 状态阈值跨越的灰色小字：不写进消息、不发给模型 */}
        {stateNotices.map((notice, index) => (
          <p key={`${notice}-${index}`} className="pet-chat__state-notice">
            {notice}
          </p>
        ))}
      </div>

      {error && (
        <div
          className={`pet-chat__error${
            cliStatus.login.phase === "success" && error.startsWith("已登录") ? " is-ok" : ""
          }`}
          role="alert"
        >
          <span>{error}</span>
          {actionError && <span className="pet-chat__error-detail">{actionError}</span>}
          {errorAction === "login-doubao" && waitingLogin && (
            <span className="pet-chat__error-detail">
              {t.chat.doubaoCliLoginWaiting(loginWaitSeconds)}
            </span>
          )}
          {errorAction === "login-doubao" && cliStatus.login.phase === "success" && (
            <span className="pet-chat__error-ok">{t.chat.doubaoCliLoginDone}</span>
          )}
          {errorAction === "login-doubao" &&
            cliStatus.login.phase === "error" &&
            cliStatus.login.message &&
            cliStatus.login.message !== error && (
              <span className="pet-chat__error-detail">{cliStatus.login.message}</span>
            )}
          <div className="pet-chat__error-actions">
            {errorAction && errorAction !== "enterprise-doubao" && (
              <button
                type="button"
                className="pet-chat__retry"
                onClick={runErrorAction}
                disabled={errorAction === "login-doubao" && waitingLogin}
              >
                {errorAction === "install-doubao" ? (
                  <Download size={12} strokeWidth={2.2} />
                ) : errorAction === "login-doubao" ? (
                  <LogIn size={12} strokeWidth={2.2} />
                ) : errorAction === "storage-doubao" ? (
                  <ClipboardCopy size={12} strokeWidth={2.2} />
                ) : (
                  <RefreshCw size={12} strokeWidth={2.2} />
                )}
                {errorActionLabel}
              </button>
            )}
            {failedPrompt && !busy && (
              <button type="button" className="pet-chat__retry" onClick={retryFailed}>
                <RotateCcw size={12} strokeWidth={2.2} />
                {t.common.retry}
              </button>
            )}
            {errorAction === "install-doubao" && (
              <button
                type="button"
                className="pet-chat__retry"
                onClick={() => {
                  setActionError("");
                  void refreshDoubaoCliStatus(true);
                }}
              >
                <RefreshCw size={12} strokeWidth={2.2} />
                {t.chat.doubaoCliRecheck}
              </button>
            )}
          </div>
          {errorAction === "install-doubao" && (
            <p className="pet-chat__error-hint">
              {t.chat.doubaoCliInstallHint}{" "}
              <button
                type="button"
                className="pet-chat__error-link"
                onClick={() => void copyInstallCommand()}
              >
                <ClipboardCopy size={12} strokeWidth={2.2} />
                {copied ? t.chat.doubaoCliCopied : t.chat.doubaoCliCopyCommand}
              </button>
            </p>
          )}
          {errorAction === "login-doubao" && waitingLogin && (
            <p className="pet-chat__error-hint">
              <button
                type="button"
                className="pet-chat__error-link"
                onClick={() => void reopenCliLogin()}
              >
                {t.chat.doubaoCliLogin}
              </button>
            </p>
          )}
          {errorAction === "enterprise-doubao" && (
            <p className="pet-chat__error-hint">
              {t.chat.doubaoCliEnterpriseHint}{" "}
              <button
                type="button"
                className="pet-chat__error-link"
                onClick={() => void openManual()}
              >
                <ExternalLink size={12} strokeWidth={2.2} />
                {t.chat.doubaoCliEnterpriseSwitchAccount}
              </button>
            </p>
          )}
          {errorAction && (
            <p className="pet-chat__error-switch">
              {errorAction === "enterprise-doubao"
                ? t.chat.doubaoCliSwitchMain
                : t.chat.doubaoCliSwitchHint}
              <button type="button" onClick={() => onSwitchBackend("dsh")}>
                {t.chat.doubaoCliSwitchDsh}
              </button>
              <button type="button" onClick={() => onSwitchBackend("local")}>
                {t.chat.doubaoCliSwitchLocal}
              </button>
            </p>
          )}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="pet-chat__attachments">
          {attachments.map((item, index) => (
            <div className="pet-chat__attachment" key={index}>
              <img src={item.thumb} alt={t.chat.imageAttached(index + 1)} />
              <button
                type="button"
                title={t.chat.imageRemove}
                aria-label={t.chat.imageRemove}
                onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="pet-chat__composer">
        <label className="pet-chat__attach" title={t.chat.imageAttach} aria-label={t.chat.imageAttach}>
          <ImagePlus size={16} strokeWidth={1.9} />
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={(event) => {
              void addImages(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }}
          />
        </label>
        <textarea
          ref={textareaRef}
          value={draft}
          rows={2}
          maxLength={4000}
          placeholder={t.chat.placeholder}
          aria-label={t.chat.placeholder}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onPaste={(event) => {
            // 直接 Ctrl+V 粘贴截图 / 复制的图片，不用先存成文件。
            const items = Array.from(event.clipboardData?.items ?? []);
            const files = items
              .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
              .map((item) => item.getAsFile())
              .filter((file): file is File => Boolean(file));
            if (files.length > 0) {
              event.preventDefault();
              void addImages(files);
            }
          }}
          onKeyDown={(event) => {
            // 中文输入法合成候选词期间按 Enter 是上屏，绝不能提前触发发送。
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <button
          className="pet-chat__send"
          type="button"
          disabled={!draft.trim() && attachments.length === 0}
          title={t.chat.send}
          aria-label={t.chat.send}
          onClick={() => void send()}
        >
          <Send size={16} strokeWidth={2} />
        </button>
      </div>
      {stickerPreview && (
        <button
          type="button"
          className="pet-chat__sticker-preview"
          aria-label="关闭表情包预览"
          onClick={() => setStickerPreview(null)}
        >
          <img src={stickerPreview} alt="" />
        </button>
      )}    </section>
  );
}
