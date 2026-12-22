// 「小狗自主刷视频」插件面板。
//
// 小狗用独立浏览器看推荐流，按兴趣整理小结，再通过聊天/气泡回传；
// 面板负责启停、登录、小结与权限设置。自动评论必须由用户在高级设置中明确开启。
//
// 信息架构按 QA `docs/qa-video-plugin-2026-11-17.md` §1 精简：
// 一行状态条 + 平台/登录 + 小结 +「高级设置」折叠 +「评论」折叠；
// 首屏不放参数、账号档案、自检、诊断、观后感草稿。

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import "./VideoAutomationPlugin.css";
import "../../App.css";
import { useVideoPluginState } from "./useVideoPluginState";
import { VideoChannelCard } from "./VideoChannelCard";
import { VideoDigestList } from "./VideoDigestList";
import { VideoTasteCard } from "./VideoTasteCard";
import { XhsDraftPanel } from "./XhsDraftPanel";
import { accountStatusLabel } from "./videoPanelLogic";
import { consumePluginSettingsRequest, usePluginSettingsRequest } from "../pluginSettingsRequest";
import {
  addWatchEntries,
  loadMemory,
  saveMemory,
  watchEntriesFromSession,
  watchMemoryEnabled,
} from "../../petMemory";
import {
  browserStatusText,
  describeVideoError,
  phaseText,
  resolvePanelError,
  type VideoErrorInfo,
} from "./videoPanelLogic";
import type { Platform } from "./types";
import { loadLocalChatConfig } from "../../localChat";

type Props = {
  onNotice: (notice: string) => void;
};

export function VideoAutomationPanel({ onNotice }: Props) {
  const video = useVideoPluginState();
  const [provider, setProvider] = useState<Platform>("bilibili");
  const [pageInterval, setPageInterval] = useState(45);
  const [maxMinutes, setMaxMinutes] = useState(30);
  const [sampleInterval, setSampleInterval] = useState(2);
  const [dailyDeliveries, setDailyDeliveries] = useState(2);
  const [autoComment, setAutoComment] = useState(false);
  // 仅预演：只生成评论、打日志、弹气泡，不真正发送（默认开）。
  const [commentDryRun, setCommentDryRun] = useState(true);
  // T-62：真实评论前先弹气泡确认；不点「发布」不提交（默认关）。
  const [commentConfirm, setCommentConfirm] = useState(video.config.commentConfirm);
  // 自动实发二次确认：默认关闭，切平台/切账号/切回预演或停止会话后一律重置。
  const [confirmedLiveComment, setConfirmedLiveComment] = useState(false);
  const [commentThinking, setCommentThinking] = useState(true);
  const [localError, setLocalError] = useState<VideoErrorInfo | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [accountName, setAccountName] = useState("小狗运营号");
  const [accountHandle, setAccountHandle] = useState("");
  const [accountPersona, setAccountPersona] = useState("温柔记录每天看到的内容，偶尔分享一条小狗视角的观察。");
  const [accountGoals, setAccountGoals] = useState("每天观看并整理内容，形成运营日志草稿。");
  const [confirmClear, setConfirmClear] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentStatus, setCommentStatus] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const accountSelectionHydrated = useRef(false);
  const snapshotProviderHydrated = useRef(false);
  const autoCommentHydrated = useRef(false);

  const snapshot = video.snapshot;
  const running = snapshot?.running ?? false;

  useEffect(() => {
    if (!snapshot) return;
    const shouldApplyProvider = snapshot.running || !snapshotProviderHydrated.current;
    if (shouldApplyProvider && (!video.activeAccount || video.activeAccount.platform === snapshot.provider || snapshot.running)) {
      setProvider(snapshot.provider);
    }
    snapshotProviderHydrated.current = true;
    setPageInterval(snapshot.intervalSeconds);
    setMaxMinutes(snapshot.maxMinutes);
    if (snapshot.running && !autoCommentHydrated.current && typeof snapshot.autoComment === "boolean") {
      setAutoComment(snapshot.autoComment);
      setCommentDryRun(snapshot.commentDryRun !== false);
      autoCommentHydrated.current = true;
    }
    if (!snapshot.running) {
      autoCommentHydrated.current = false;
    }
  }, [snapshot, video.activeAccount]);

  useEffect(() => {
    if (!video.activeAccountLoaded || accountSelectionHydrated.current) return;
    accountSelectionHydrated.current = true;
    if (video.activeAccount) {
      setSelectedAccountId(video.activeAccount.id);
      setProvider(video.activeAccount.platform);
    }
  }, [video.activeAccount, video.activeAccountLoaded]);

  useEffect(() => {
    const selected = video.accounts.find((item) => item.id === selectedAccountId);
    if (selected && selected.platform !== provider) setSelectedAccountId("");
  }, [provider, selectedAccountId, video.accounts]);

  useEffect(() => {
    setConfirmedLiveComment(false);
  }, [provider, selectedAccountId]);

  // 卡片 / 独立窗口的「设置」意图：展开「高级设置」、滚动到可见处并聚焦第一个参数。
  const advancedRef = useRef<HTMLDetailsElement | null>(null);
  const settingsRequest = usePluginSettingsRequest("video-automation");
  useEffect(() => {
    if (!settingsRequest) return;
    consumePluginSettingsRequest("video-automation", settingsRequest.nonce);
    const node = advancedRef.current;
    if (!node) return;
    node.open = true;
    node.scrollIntoView({ block: "nearest" });
    node.querySelector<HTMLElement>("input")?.focus();
  }, [settingsRequest]);

  // U3：错误优先用组件里的即时错误，其次一定回落读取 Rust snapshot 的持久错误，
  // 这样浮层被抢焦点收起、面板重挂载后仍然能看到上次失败原因。
  const panelError = resolvePanelError({
    localError,
    snapshotErrorCode: snapshot?.errorCode,
    snapshotError: snapshot?.error,
    interruptedPhase: snapshot?.phase === "interrupted",
  });

  const start = useCallback(async () => {
    setLocalError(null);
    try {
      const chatConfig = loadLocalChatConfig();
      const effectiveDryRun = commentDryRun || !autoComment || !confirmedLiveComment;
      const liveCommentConfirmation =
        autoComment && !effectiveDryRun && confirmedLiveComment
          ? {
              confirmed: true,
              platform: provider,
              accountId: selectedAccountId || null,
            }
          : undefined;
      await video.start(provider, selectedAccountId || undefined, {
        autoComment,
        commentDryRun: effectiveDryRun,
        commentConfirm,
        liveCommentConfirmation,
        commentModel: {
          backend: chatConfig.backend,
          baseUrl: chatConfig.baseUrl,
          model: chatConfig.model,
          apiKey: chatConfig.apiKey.trim() || null,
          character: "xiaobai",
          maxTokens: Math.min(chatConfig.maxTokens, 1024),
          thinking: commentThinking,
          doubaoModel: chatConfig.doubaoModel.trim(),
          doubaoEffort: chatConfig.doubaoEffort || "low",
          temperature: chatConfig.temperature,
          topP: chatConfig.topP,
        },
      });
      onNotice(provider === "bilibili" ? "小狗开始看 B 站了" : "小狗开始看抖音了");
    } catch (reason) {
      const info = describeVideoError(reason, "启动失败，请稍后再试。");
      setLocalError(info);
      onNotice(`启动失败：${info.message}`);
    }
  }, [autoComment, commentDryRun, commentConfirm, commentThinking, confirmedLiveComment, onNotice, provider, selectedAccountId, video]);

  const stop = useCallback(async () => {
    setLocalError(null);
    try {
      await video.stop();
      await video.loadBrowserStatus();
      onNotice("小狗已停止观看，专用浏览器已关闭");
      // 观看记忆：只记强兴趣/看较久/进 digest 的条目，写进 petMemory.watch[]。
      try {
        const sessionId = video.snapshot?.sessionId;
        if (sessionId && isTauri()) {
          const detail = await invoke<{
            items?: Array<{
              itemKey?: string;
              title?: string;
              author?: string | null;
              canonicalUrl?: string | null;
              watchedSeconds?: number;
              completionPercent?: number | null;
              verdict?: { level?: string | null } | null;
              tags?: string[];
            }>;
            digest?: { items?: Array<{ itemKey?: string; title?: string; whyLine?: string | null }>; reflection?: string | null } | null;
          }>("video_get_session", { sessionId });
          const { entries, skippedUrls, strongCount } = watchEntriesFromSession(detail);
          const enabled = watchMemoryEnabled();
          for (const url of skippedUrls) {
            console.info("[WATCH_MEMORY_SKIP]", { reason: "weak", url });
          }
          const memory = addWatchEntries(loadMemory(), entries, Date.now(), enabled);
          saveMemory(memory);
          const report = {
            at: Date.now(),
            enabled,
            added: enabled ? entries.length : 0,
            skipped: skippedUrls.length,
            strong: strongCount,
            sessionId,
          };
          try {
            window.localStorage.setItem("maltese-watch-debug", JSON.stringify(report));
          } catch {
            // 忽略
          }
          console.info("[WATCH_MEMORY_ADD]", report);
        }
      } catch (reason) {
        console.info("[WATCH_MEMORY_SKIP]", { reason: "session_read_failed", error: String(reason) });
      }
    } catch (reason) {
      setLocalError(describeVideoError(reason, "停止失败。"));
    }
  }, [onNotice, video]);

  const openLogin = useCallback(async () => {
    if (!isTauri() || loginBusy) return;
    setLocalError(null);
    setLoginBusy(true);
    try {
      const account = video.accounts.find((item) => item.id === selectedAccountId);
      if (account) {
        await video.openAccountLogin(account);
        onNotice(`已打开「${account.displayName}」的专用浏览器，登录完点「我已登录」`);
      } else {
        // U2：后端会校验「真的出现了可见登录窗」才返回成功。
        await invoke("video_open_login_window", { provider });
        onNotice("已打开小狗专用浏览器，请登录一次");
      }
      await video.loadBrowserStatus();
    } catch (reason) {
      const info = describeVideoError(reason, "打开专用浏览器登录失败，请稍后再试。");
      setLocalError(info);
      onNotice(`打开专用浏览器登录失败：${info.message}`);
    } finally {
      setLoginBusy(false);
    }
  }, [loginBusy, onNotice, provider, selectedAccountId, video]);

  const createAccount = useCallback(async () => {
    setLocalError(null);
    try {
      const account = await video.createAccount({
        platform: provider,
        displayName: accountName,
        handle: accountHandle,
        persona: accountPersona,
        goals: accountGoals,
      });
      setSelectedAccountId(account.id);
      setProvider(account.platform);
      await video.setActiveAccount(account.id);
      onNotice(`已创建「${account.displayName}」账号档案`);
    } catch (reason) {
      setLocalError(describeVideoError(reason, "创建账号档案失败。"));
    }
  }, [accountGoals, accountHandle, accountName, accountPersona, onNotice, provider, video]);

  const saveConfig = useCallback(async () => {
    setLocalError(null);
    try {
      await video.updateConfig({
        provider,
        pageIntervalSeconds: Math.max(15, Math.round(pageInterval)),
        maxMinutes: Math.max(1, Math.round(maxMinutes)),
        sampleIntervalSeconds: Math.min(5, Math.max(1, Math.round(sampleInterval))),
        dailyDeliveries: Math.min(5, Math.max(1, Math.round(dailyDeliveries))),
        ...(running
          ? {
              ...(autoComment ? {} : { autoComment: false }),
              ...(commentDryRun ? { commentDryRun: true } : {}),
            }
          : { autoComment, commentDryRun }),
        commentConfirm,
      });
      onNotice("本轮观看参数已生效（重开面板会回到已保存值）");
      await video.refresh();
    } catch (reason) {
      setLocalError(describeVideoError(reason, "配置超出允许范围，请检查输入。"));
    }
  }, [autoComment, commentConfirm, commentDryRun, dailyDeliveries, maxMinutes, onNotice, pageInterval, provider, running, sampleInterval, video]);

  const closeBrowser = useCallback(async () => {
    setLocalError(null);
    try {
      await video.closeBrowser();
      onNotice("已关闭专用浏览器");
    } catch (reason) {
      setLocalError(describeVideoError(reason, "关闭专用浏览器失败。"));
    }
  }, [onNotice, video]);

  const clearData = useCallback(async () => {
    setConfirmClear(false);
    setLocalError(null);
    try {
      await video.clearData(false);
      onNotice("已清空观看数据（登录 profile 保留）");
    } catch (reason) {
      setLocalError(describeVideoError(reason, "清空失败。"));
    }
  }, [onNotice, video]);

  const postComment = async () => {
    const text = commentDraft.trim();
    if (!text || commentBusy) return;
    setCommentBusy(true);
    setCommentStatus("正在把评论输入到视频页面…");
    try {
      const report = await invoke<{
        ok: boolean;
        reason: string;
        message: string;
        platform: string;
      }>("video_post_comment", { text });
      if (report.ok) {
        setCommentStatus("评论已提交，去页面里确认一下是否显示");
        setCommentDraft("");
      } else {
        setCommentStatus(report.message || `没发出去（${report.reason}）`);
      }
    } catch (reason) {
      setCommentStatus(`发送失败：${describeVideoError(reason, "请稍后再试。").message}`);
    } finally {
      setCommentBusy(false);
    }
  };

  const selectedAccount = video.accounts.find((item) => item.id === selectedAccountId) ?? null;
  const loginState = snapshot?.provider === provider
    ? snapshot.loggedIn === true ? "已登录" : snapshot.loggedIn === false ? "未登录" : "登录状态待检测"
    : "登录状态待检测";
  const loginLabel = selectedAccount ? `${selectedAccount.displayName} · ${loginState}` : loginState;
  const statusLabel = !running && panelError
    ? "本轮失败"
    : phaseText(running, snapshot?.phase ?? "idle", snapshot?.waitingForBrowser ?? false, snapshot?.errorCode);

  return (
    <section className="video-automation" aria-label="小狗刷视频">
      {/* 一行状态条 + 唯一主按钮 */}
      <div className="video-automation__statusbar">
        <div className="video-automation__status">
          <span className="assistant-panel__label">小狗刷视频</span>
          <strong className={`video-automation__phase${running ? " is-running" : ""}`}>{statusLabel}</strong>
          <span className="video-automation__steps">
            条目 {snapshot?.itemCount ?? 0} · 强兴趣 {snapshot?.strongCount ?? 0}
          </span>
          <span className="video-automation__steps">
            评论 {snapshot?.commentCount ?? 0} 条（预演 {snapshot?.commentDryRunCount ?? 0} 条）
          </span>
        </div>
        <button
          type="button"
          className={`video-automation__primary${running ? " is-stop" : ""}`}
          onClick={() => void (running ? stop() : start())}
        >
          {running ? "停下" : "开始看"}
        </button>
      </div>
      {snapshot?.lastCommentText ? (
        <p className="video-automation__last-comment" aria-live="polite">
          小狗评论{snapshot.lastCommentDryRun ? "（预演）" : snapshot.lastCommentVerified ? "（已发）" : "（未验证）"}：{snapshot.lastCommentText}
        </p>
      ) : null}

      {panelError && (
        <div className="video-automation__error" role="alert">
          <span>{panelError.message}</span>
          {panelError.code && (
            <code className="video-automation__error-code" title="诊断码（排障用）">
              {panelError.code}
            </code>
          )}
        </div>
      )}
      {snapshot?.degraded && (
        <p className="video-automation__muted">当前使用较低能力通道，时长与互动可能不完整。</p>
      )}
      {video.autoCommentNotice && (
        <p
          className={`video-comment-notice ${
            video.autoCommentNotice.ok
              ? "video-comment-notice--ok"
              : "video-comment-notice--failed"
          }`}
          role="status"
        >
          {video.autoCommentNotice.ok ? "✅ 自动评论：" : "⚠️ 自动评论："}
          {video.autoCommentNotice.message}
        </p>
      )}

      {/* 平台 + 登录：一行 */}
      <div className="video-automation__row">
        <label className="video-automation__provider">
          <span>平台</span>
          <select
            value={provider}
            disabled={running}
            onChange={(event) => setProvider(event.currentTarget.value as Platform)}
          >
            <option value="bilibili">B站推荐流</option>
            <option value="douyin">抖音推荐流</option>
            <option value="xiaohongshu">小红书（采集 · 评论 · 草稿）</option>
          </select>
        </label>
        <span className="video-automation__hint">登录要求：需账号登录；请在专用浏览器扫码登录</span>
        <span className="video-automation__risk-hint">登录、验证码与风控需人工处理</span>
        <span className="video-automation__login" title="所有平台都需在专用浏览器登录">
          登录：{loginLabel}
        </span>
        <button
          type="button"
          className="video-automation__secondary"
          disabled={loginBusy}
          onClick={() => void openLogin()}
        >
          {loginBusy ? "等待登录…" : "打开专用浏览器登录"}
        </button>
        {selectedAccount?.status === "awaitingLogin" && (
          <button
            type="button"
            className="video-automation__secondary"
            onClick={() => void video.markAccountReady(selectedAccount.id)}
          >
            我已登录
          </button>
        )}
      </div>

      <VideoDigestList
        pendingCount={snapshot?.pendingCount ?? 0}
        preview={video.preview}
        latestDigest={video.latestDigest}
        sessions={video.sessions}
        sessionsError={video.sessionsError}
        accounts={video.accounts}
        onTake={() => void video.takePending()}
        onLoadSessions={() => void video.loadSessions()}
      />

      {/* 口味偏好收进折叠块：首屏只留状态条、平台登录和小结，界面更简洁。 */}
      <details className="video-automation__taste-fold">
        <summary>视频口味（聊天里说的偏好）</summary>
        <VideoTasteCard taste={video.taste} busy={running} onReset={video.resetTaste} />
      </details>

      {provider === "xiaohongshu" && <XhsDraftPanel />}

      {/* 高级设置：参数 / 账号档案 / 自检与诊断 / 清空数据 */}
      <details className="video-automation__advanced" ref={advancedRef} data-plugin-settings="video-automation">
        <summary>高级设置</summary>
        <div className="video-automation__advanced-body">
          <p className="video-automation__muted">
            观看参数仅本次运行有效：重开面板或重启后会回到已保存值（平台、时长上限会跟随上次启动）。
          </p>
          <div className="video-automation__params">
            <label>
              每次翻页
              <input type="number" min={15} max={600} value={pageInterval} onChange={(event) => setPageInterval(Number(event.currentTarget.value) || 45)} /> 秒
            </label>
            <label>
              上限
              <input type="number" min={1} max={240} value={maxMinutes} onChange={(event) => setMaxMinutes(Number(event.currentTarget.value) || 30)} /> 分钟
            </label>
            <label>
              采集间隔
              <input type="number" min={1} max={5} value={sampleInterval} onChange={(event) => setSampleInterval(Number(event.currentTarget.value) || 2)} /> 秒
            </label>
            <label>
              每天投递
              <input type="number" min={1} max={5} value={dailyDeliveries} onChange={(event) => setDailyDeliveries(Number(event.currentTarget.value) || 2)} /> 次
            </label>
            <label className="video-automation__permission">
              <input
                type="checkbox"
                checked={autoComment}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setAutoComment(checked);
                  if (!checked) {
                    setConfirmedLiveComment(false);
                    if (running) {
                      void video.updateConfig({ autoComment: false, commentDryRun: true });
                    }
                  }
                }}
              />
              允许小狗根据视频内容自动评论
            </label>
            <label className="video-automation__permission">
              <input
                type="checkbox"
                checked={commentDryRun}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setCommentDryRun(checked);
                  if (checked) {
                    setConfirmedLiveComment(false);
                    if (running) {
                      void video.updateConfig({ commentDryRun: true });
                    }
                  }
                }}
              />
              仅预演评论（不真正发送）
            </label>
            {autoComment && !commentDryRun && (
              <>
                <label className="video-automation__permission">
                  <input
                    type="checkbox"
                    checked={commentConfirm}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setCommentConfirm(checked);
                      if (running) {
                        void video.updateConfig({ commentConfirm: checked }).catch(() => undefined);
                      }
                    }}
                  />
                  每条评论先弹气泡确认（不点「发布」绝不发送；受 10 分钟间隔与免打扰时段限制）
                </label>
                <label className="video-automation__permission">
                  <input
                    type="checkbox"
                    checked={confirmedLiveComment}
                    disabled={running}
                    onChange={(event) => setConfirmedLiveComment(event.currentTarget.checked)}
                  />
                  我已确认本次由「{selectedAccount ? selectedAccount.displayName : "默认浏览器档案"}（{provider === "bilibili" ? "B 站" : provider === "douyin" ? "抖音" : "小红书"}）」自动发布真实评论
                </label>
              </>
            )}
            <label className="video-automation__check">
              <input type="checkbox" checked={commentThinking} onChange={(event) => setCommentThinking(event.currentTarget.checked)} />
              深度思考（质量优先，较慢）
            </label>
            <button type="button" className="video-automation__secondary" onClick={() => void saveConfig()}>
              保存参数
            </button>
          </div>
          <p className="video-automation__muted">
            自动评论默认关闭，预演默认开启。预演只调用模型并显示结果，不会操作平台评论框；关闭预演后才会尝试发送，并在页面回读验证。勾选「每条评论先弹气泡确认」后，必须点气泡上的「发布」才会提交，取消/超时/切走/停止一律不发送（10 分钟间隔、每日 10 条、60s 超时，复用主动聊天免打扰）。
          </p>

          <div className="video-automation__row video-automation__browser">
            {provider === "xiaohongshu" && (
            <span className="video-automation__account">
              小红书：
              {snapshot?.xhsLoginKnown
                ? snapshot.xhsLoginOk
                  ? `已登录${snapshot.xhsLoginName ? ` ${snapshot.xhsLoginName}` : ""}`
                  : "未登录"
                : "未知"}
            </span>
          )}
          <span className="video-automation__muted">专用浏览器：{browserStatusText(video.browserStatus)}</span>
            <button type="button" className="video-automation__link" onClick={() => void video.loadBrowserStatus()}>
              刷新
            </button>
            <button type="button" className="video-automation__secondary" onClick={() => void closeBrowser()}>
              关闭专用浏览器
            </button>
          </div>

          <details className="video-automation__account">
            <summary>账号档案（可选）</summary>
            <div className="video-automation__row">
              <select
                value={selectedAccountId}
                disabled={running}
                onChange={(event) => {
                  const id = event.currentTarget.value;
                  setSelectedAccountId(id);
                  if (id) void video.setActiveAccount(id);
                }}
              >
                <option value="">默认浏览器档案（需登录）</option>
                {video.accounts.filter((item) => item.platform === provider).map((item) => (
                  <option key={item.id} value={item.id}>{item.displayName} · {accountStatusLabel(item.status)}</option>
                ))}
              </select>
            </div>
            <div className="video-automation__account-form">
              <input value={accountName} maxLength={32} placeholder="账号名称" onChange={(event) => setAccountName(event.currentTarget.value)} />
              <input value={accountHandle} maxLength={64} placeholder="平台昵称或账号（可选）" onChange={(event) => setAccountHandle(event.currentTarget.value)} />
              <input value={accountPersona} maxLength={500} placeholder="小狗人设" onChange={(event) => setAccountPersona(event.currentTarget.value)} />
              <input value={accountGoals} maxLength={500} placeholder="运营目标" onChange={(event) => setAccountGoals(event.currentTarget.value)} />
              <button type="button" className="video-automation__secondary" disabled={running} onClick={() => void createAccount()}>
                创建小狗账号档案
              </button>
            </div>
            <p className="video-automation__muted">
              创建档案不会替你绕过手机号、邮箱或验证码；请在专用浏览器里完成登录后点「我已登录」。
            </p>
          </details>

          <VideoChannelCard
            matrix={video.probeMatrix?.platform === provider ? video.probeMatrix.channels : null}
            channel={video.channel}
            diagnostics={video.diagnostics}
            onProbe={() => void video.probeChannels(provider)}
          />

          <div className="video-automation__danger-zone">
            {confirmClear ? (
              <>
                <span className="video-automation__muted">确认清空观看历史、画像与待投递小结？登录 profile 会保留。</span>
                <button type="button" className="video-automation__danger" onClick={() => void clearData()}>
                  确认清空
                </button>
                <button type="button" className="video-automation__secondary" onClick={() => setConfirmClear(false)}>
                  取消
                </button>
              </>
            ) : (
              <button type="button" className="video-automation__danger" onClick={() => setConfirmClear(true)}>
                清空观看数据（保留登录）
              </button>
            )}
          </div>
        </div>
      </details>

      {/* 评论（可选） */}
      <details className="video-automation__comment">
        <summary>评论（可选，自动评论需在高级设置授权）</summary>
        <textarea
          rows={3}
          maxLength={200}
          value={commentDraft}
          placeholder="写一条评论（1–200 字），发到当前打开的视频下面"
          onChange={(event) => setCommentDraft(event.currentTarget.value)}
        />
        <div className="video-automation__row">
          <button
            type="button"
            className="video-automation__secondary"
            disabled={commentBusy || !commentDraft.trim()}
            onClick={() => void postComment()}
          >
            {commentBusy ? "发送中…" : "发送评论"}
          </button>
          <span className="video-automation__muted">{commentDraft.length > 0 ? `${commentDraft.length}/200` : ""}</span>
        </div>
        {commentStatus && <p className="video-automation__muted" role="status">{commentStatus}</p>}
      </details>
    </section>
  );
}

/** 账号状态徽标文案（下拉与「登录：」共用；QA D3 已统一成中文）。 */
export { accountStatusLabel };
