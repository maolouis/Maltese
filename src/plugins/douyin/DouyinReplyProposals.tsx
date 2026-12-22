// T-61：AI 回复提案列表 + 人工确认卡。
//
// 约束：
// - 这里只负责展示和把主人的明确点击转成后端命令；任何按钮点击前都不会
//   调用写路径，确认卡必须逐项展示账号 / 作品 / 目标评论 / 回复全文。
// - 不提供任何 hover-only 的操作：卡片与按钮在鼠标悬停、键盘聚焦、触屏
//   设备上都可达（样式见 DouyinOpenCliPlugin.css 的 card hover 区块）。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { describeDouyinError, douyinApi } from "./douyinApi";
import { formatDateTimeFromSeconds } from "./douyinFormat";
import {
  canCancelProposal,
  canConfirmProposal,
  canReadbackProposal,
  describeProposalBlock,
  formatRemainingSeconds,
  isProposalPending,
  isProposalSubmitted,
  proposalResultMessage,
  proposalStateLabel,
} from "./proposalState";
import type { DouyinOpsCapabilities, ReplyProposal } from "./types";

function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function DouyinReplyProposals({
  focusProposalId,
  onFocusHandled,
  refreshKey,
  onNotice,
  onError,
}: {
  focusProposalId: string | null;
  onFocusHandled: () => void;
  /** 登录态 / CLI 版本变化时递增，用来重新探测 comment 能力。 */
  refreshKey: string;
  onNotice: (text: string) => void;
  onError: (message: string) => void;
}) {
  const [capabilities, setCapabilities] = useState<DouyinOpsCapabilities | null>(null);
  const [proposals, setProposals] = useState<ReplyProposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [active, setActive] = useState<ReplyProposal | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const onFocusHandledRef = useRef(onFocusHandled);
  onFocusHandledRef.current = onFocusHandled;

  const updateProposal = useCallback((view: ReplyProposal) => {
    setProposals((current) => {
      const exists = current.some((item) => item.id === view.id);
      const next = exists
        ? current.map((item) => (item.id === view.id ? view : item))
        : [view, ...current];
      return [...next].sort((left, right) => right.createdAt - left.createdAt);
    });
    setActive((current) => (current && current.id === view.id ? view : current));
  }, []);

  const refreshList = useCallback(async (quiet = true) => {
    try {
      const list = await douyinApi.listProposals();
      setProposals(list);
      setActive((current) =>
        current ? (list.find((item) => item.id === current.id) ?? current) : current,
      );
      setLoadError(null);
    } catch (unknown) {
      if (!quiet) setLoadError(describeDouyinError(unknown));
    }
  }, []);

  const refreshCapabilities = useCallback(async () => {
    try {
      setCapabilities(await douyinApi.opsCapabilities());
    } catch {
      // 能力探测失败不阻塞方案列表；下次刷新或登录态变化时再试。
    }
  }, []);

  const refreshAll = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await Promise.all([refreshList(false), refreshCapabilities()]);
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [refreshList, refreshCapabilities]);

  useEffect(() => {
    setLoading(true);
    void refreshAll().finally(() => setLoading(false));
  }, [refreshAll, refreshKey]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      try {
        const offCreated = await listen<{ proposalId: string; summary: string }>(
          "douyin-proposal-created",
          () => {
            if (!disposed) void refreshList(true);
          },
        );
        if (disposed) {
          offCreated();
          return;
        }
        unlisteners.push(offCreated);
        const offUpdated = await listen<ReplyProposal>("douyin-proposal-updated", (event) => {
          if (!disposed && event.payload && typeof event.payload.id === "string") {
            updateProposal(event.payload);
          }
        });
        if (disposed) {
          offUpdated();
          return;
        }
        unlisteners.push(offUpdated);
      } catch {
        // 事件监听不可用时仍有轮询兜底。
      }
    })();
    return () => {
      disposed = true;
      for (const off of unlisteners) off();
    };
  }, [refreshList, updateProposal]);

  useEffect(() => {
    const clock = window.setInterval(() => setNowMs(Date.now()), 1000);
    const poll = window.setInterval(() => {
      if (document.hidden) return;
      void refreshList(true);
    }, 4000);
    return () => {
      window.clearInterval(clock);
      window.clearInterval(poll);
    };
  }, [refreshList]);

  useEffect(() => {
    if (!focusProposalId) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await douyinApi.listProposals();
        if (cancelled) return;
        setProposals(list);
        const hit = list.find((item) => item.id === focusProposalId);
        if (hit) {
          setActive(hit);
          setChecked(false);
          setCardError(null);
          setBusy(null);
        }
      } catch (unknown) {
        if (!cancelled) onError(describeDouyinError(unknown));
      } finally {
        if (!cancelled) onFocusHandledRef.current();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [focusProposalId, onError]);

  const pendingCount = useMemo(
    () => proposals.filter((item) => isProposalPending(item.state)).length,
    [proposals],
  );

  const openCard = (proposal: ReplyProposal) => {
    setActive(proposal);
    setChecked(false);
    setCardError(null);
    setBusy(null);
  };

  const closeCard = () => {
    if (busy === "confirm" || busy === "submit") return;
    setActive(null);
    setChecked(false);
    setCardError(null);
  };

  const confirmAndSubmit = async () => {
    if (!active || busy) return;
    if (!canConfirmProposal(active.state, checked, Boolean(busy), capabilities ? capabilities.canSubmit : null)) {
      return;
    }
    setCardError(null);
    setBusy("confirm");
    let confirmed: ReplyProposal;
    try {
      confirmed = await douyinApi.confirmProposal(active.id, active.snapshotDigest);
      updateProposal(confirmed);
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setCardError(message);
      onError(message);
      setBusy(null);
      await refreshList(true);
      return;
    }
    setBusy("submit");
    try {
      const result = await douyinApi.submitProposal(confirmed.id);
      updateProposal(result);
      const message = proposalResultMessage(result.state, result.submission, result.errorMessage);
      if (result.state === "failed" || result.state === "blocked") onError(message);
      else onNotice(message);
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setCardError(message);
      onError(message);
      await refreshList(true);
    } finally {
      setBusy(null);
    }
  };

  const submitConfirmedActive = async () => {
    if (!active || busy || active.state !== "confirmed") return;
    setCardError(null);
    setBusy("submit");
    try {
      const result = await douyinApi.submitProposal(active.id);
      updateProposal(result);
      const message = proposalResultMessage(result.state, result.submission, result.errorMessage);
      if (result.state === "failed" || result.state === "blocked") onError(message);
      else onNotice(message);
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setCardError(message);
      onError(message);
      await refreshList(true);
    } finally {
      setBusy(null);
    }
  };

  const cancelProposalById = async (proposal: ReplyProposal) => {
    if (busy) return;
    setCardError(null);
    setBusy("cancel");
    try {
      const result = await douyinApi.cancelProposal(proposal.id);
      updateProposal(result);
      onNotice("提案已取消，不会发送。");
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setCardError(message);
      onError(message);
      await refreshList(true);
    } finally {
      setBusy(null);
    }
  };

  const readbackActive = async () => {
    if (!active || busy) return;
    setCardError(null);
    setBusy("readback");
    try {
      const result = await douyinApi.readbackProposal(active.id);
      updateProposal(result);
      onNotice(proposalResultMessage(result.state, result.submission, result.errorMessage));
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setCardError(message);
      onError(message);
    } finally {
      setBusy(null);
    }
  };

  const blockText =
    capabilities && !capabilities.canSubmit && capabilities.blockCode
      ? describeProposalBlock(capabilities.blockCode, capabilities.blockMessage)
      : "";

  return (
    <section className="douyin-card douyin-proposals" aria-label="AI 回复提案">
      <header className="douyin-card__head">
        <div>
          <h2>
            AI 回复提案
            <span className="douyin-proposals__count">
              {pendingCount > 0 ? `${pendingCount} 条待确认` : "暂无待确认"}
            </span>
          </h2>
          <p className="douyin-muted">
            AI 只能读取数据或生成提案；每条回复都要你在这里核对发送账号、目标评论和回复全文后手动确认，后端才会发送并尝试回读。
          </p>
        </div>
        <button
          type="button"
          className="douyin-button douyin-button--ghost"
          onClick={() => void refreshAll()}
          disabled={refreshing}
        >
          {refreshing ? "刷新中…" : "刷新提案"}
        </button>
      </header>

      {blockText && (
        <p className="douyin-warning douyin-proposals__block" role="status">
          {blockText}
        </p>
      )}
      {loadError && (
        <p className="douyin-error" role="alert">
          {loadError}
        </p>
      )}

      {loading ? (
        <p className="douyin-empty">正在读取回复提案…</p>
      ) : proposals.length === 0 ? (
        <p className="douyin-empty">
          暂时没有回复提案。在桌宠聊天里说「看看抖音评论」「回复某条评论：…」，或在评论区点「回复」起草，都会先生成待确认提案，不会自动发送。
        </p>
      ) : (
        <div className="douyin-proposal-list">
          {proposals.map((proposal) => (
            <article
              key={proposal.id}
              className={`douyin-proposal-card is-${proposal.state}`}
              aria-label={`回复提案：${proposalStateLabel(proposal.state)}`}
            >
              <div className="douyin-proposal-card__head">
                <span className={`douyin-proposal-badge is-${proposal.state}`}>
                  {proposalStateLabel(proposal.state)}
                </span>
                <span className="douyin-muted">
                  {proposal.sourceChannel === "pet-chat" ? "来自桌宠聊天" : "来自评论区"} ·{" "}
                  {formatDateTimeFromSeconds(proposal.createdAt)}
                </span>
              </div>
              <p className="douyin-proposal-card__title">
                《{proposal.videoTitle}》 · 回复 @{proposal.commentAuthor}
              </p>
              <p className="douyin-proposal-card__comment">
                评论：{truncateText(proposal.commentText, 90)}
              </p>
              <blockquote className="douyin-proposal-card__reply">{proposal.replyText}</blockquote>
              {proposal.state === "proposed" && (
                <p className="douyin-muted douyin-proposal-card__meta">
                  有效期 {formatRemainingSeconds(proposal.expiresAt, nowMs)} · 确认后 120 秒内有效
                </p>
              )}
              {isProposalSubmitted(proposal.state) && (
                <p className="douyin-muted douyin-proposal-card__meta">
                  {proposalResultMessage(proposal.state, proposal.submission, proposal.errorMessage)}
                </p>
              )}
              <div className="douyin-proposal-card__actions">
                <button
                  type="button"
                  className="douyin-button douyin-button--primary"
                  onClick={() => openCard(proposal)}
                >
                  {proposal.state === "proposed"
                    ? "查看并确认"
                    : proposal.state === "confirmed"
                      ? "查看并发送"
                      : "查看详情"}
                </button>
                {canCancelProposal(proposal.state) && (
                  <button
                    type="button"
                    className="douyin-button douyin-button--ghost"
                    onClick={() => void cancelProposalById(proposal)}
                    disabled={Boolean(busy)}
                  >
                    取消提案
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}

      {active && (
        <div className="douyin-modal" role="presentation">
          <div
            className="douyin-modal__panel douyin-proposal-confirm"
            role="dialog"
            aria-modal="true"
            aria-label="确认回复提案"
          >
            <header className="douyin-proposal-confirm__head">
              <div>
                <h3>确认回复提案</h3>
                <p className="douyin-muted">
                  提案 {active.id} · {proposalStateLabel(active.state)}
                </p>
              </div>
              <button
                type="button"
                className="douyin-icon-button"
                onClick={closeCard}
                aria-label="关闭"
                disabled={busy === "confirm" || busy === "submit"}
              >
                ×
              </button>
            </header>

            <dl className="douyin-proposal-confirm__meta">
              <div>
                <dt>发送账号</dt>
                <dd>{active.accountNickname}</dd>
              </div>
              <div>
                <dt>作品</dt>
                <dd>
                  《{active.videoTitle}》<span className="douyin-muted"> · ID {active.videoId}</span>
                </dd>
              </div>
              <div>
                <dt>目标评论</dt>
                <dd>
                  @{active.commentAuthor}
                  <span className="douyin-muted"> · ID {active.commentId}</span>
                </dd>
              </div>
              <div>
                <dt>来源</dt>
                <dd>
                  {active.sourceChannel === "pet-chat" ? "桌宠聊天 AI 提案" : "评论区手动起草"} ·{" "}
                  {active.sourceWindow}
                </dd>
              </div>
              <div>
                <dt>有效期</dt>
                <dd>
                  {active.state === "proposed"
                    ? formatRemainingSeconds(active.expiresAt, nowMs)
                    : active.confirmExpiresAt && active.state === "confirmed"
                      ? `确认窗口 ${formatRemainingSeconds(active.confirmExpiresAt, nowMs)}`
                      : formatDateTimeFromSeconds(active.expiresAt)}
                </dd>
              </div>
            </dl>

            <div className="douyin-proposal-confirm__quote">
              <span className="douyin-muted">原评论</span>
              <blockquote>{active.commentText}</blockquote>
            </div>
            <div className="douyin-proposal-confirm__quote douyin-proposal-confirm__quote--reply">
              <span className="douyin-muted">将发布的回复全文</span>
              <blockquote>{active.replyText}</blockquote>
            </div>

            <p className="douyin-proposal-confirm__result" role="status">
              {proposalResultMessage(active.state, active.submission, active.errorMessage)}
            </p>
            {cardError && (
              <p className="douyin-error" role="alert">
                {cardError}
              </p>
            )}

            {active.state === "proposed" && (
              <label className="douyin-check">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                  disabled={Boolean(busy)}
                />
                我已核对发送账号、目标评论和回复全文
              </label>
            )}
            {active.state === "proposed" && capabilities && !capabilities.canSubmit && blockText && (
              <p className="douyin-warning">{blockText}</p>
            )}

            <div className="douyin-modal__actions">
              {canCancelProposal(active.state) && (
                <button
                  type="button"
                  className="douyin-button"
                  onClick={() => void cancelProposalById(active)}
                  disabled={Boolean(busy)}
                >
                  {busy === "cancel" ? "正在取消…" : "取消提案"}
                </button>
              )}
              {active.state === "proposed" && (
                <button
                  type="button"
                  className="douyin-button douyin-button--primary"
                  onClick={() => void confirmAndSubmit()}
                  disabled={
                    !canConfirmProposal(
                      active.state,
                      checked,
                      Boolean(busy),
                      capabilities ? capabilities.canSubmit : null,
                    )
                  }
                >
                  {busy === "confirm"
                    ? "正在确认…"
                    : busy === "submit"
                      ? "正在发送并回读…"
                      : "确认并发送"}
                </button>
              )}
              {active.state === "confirmed" && (
                <button
                  type="button"
                  className="douyin-button douyin-button--primary"
                  onClick={() => void submitConfirmedActive()}
                  disabled={Boolean(busy) || (capabilities ? !capabilities.canSubmit : false)}
                >
                  {busy === "submit" ? "正在发送并回读…" : "发送已确认的提案"}
                </button>
              )}
              {canReadbackProposal(active.state) && (
                <button
                  type="button"
                  className="douyin-button douyin-button--ghost"
                  onClick={() => void readbackActive()}
                  disabled={Boolean(busy)}
                >
                  {busy === "readback" ? "正在回读…" : "重新回读"}
                </button>
              )}
              <button
                type="button"
                className="douyin-button"
                onClick={closeCard}
                disabled={busy === "confirm" || busy === "submit"}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}