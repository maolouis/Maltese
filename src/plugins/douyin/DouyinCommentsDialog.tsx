// 作品评论区弹层。回复走两步：先在这里核对目标评论与文本，再勾选确认，
// 后端才会带 confirmed=true 调 CLI；不做任何静默发送。

import { useEffect, useState } from "react";
import { describeDouyinError, douyinApi } from "./douyinApi";
import { formatCount, formatDateTimeFromSeconds } from "./douyinFormat";
import type { Comment, CommentPage, Video } from "./types";

type PendingReply = {
  comment: Comment;
  text: string;
};

export function DouyinCommentsDialog({
  video,
  onClose,
  onNotice,
  onError,
}: {
  video: Video;
  onClose: () => void;
  onNotice: (text: string) => void;
  onError: (error: string) => void;
}) {
  const [comments, setComments] = useState<Comment[]>([]);
  const [page, setPage] = useState<CommentPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [replyTarget, setReplyTarget] = useState<Comment | null>(null);
  const [replyText, setReplyText] = useState("");
  const [pending, setPending] = useState<PendingReply | null>(null);
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadFirst = async () => {
    setLoading(true);
    setError("");
    try {
      const result = await douyinApi.comments(video.id, 20);
      setPage(result);
      setComments(result.comments);
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setError(message);
      onError(message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadFirst();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.id]);

  const loadMore = async () => {
    if (!page?.hasMore || !page.cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const result = await douyinApi.comments(video.id, 20, page.cursor);
      setPage(result);
      setComments((current) => [...current, ...result.comments]);
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      setLoadingMore(false);
    }
  };

  const beginReply = (comment: Comment) => {
    setReplyTarget(comment);
    setReplyText("");
    setPending(null);
    setChecked(false);
  };

  const prepareConfirm = () => {
    const text = replyText.trim();
    if (!replyTarget || !text) return;
    setPending({ comment: replyTarget, text });
    setChecked(false);
  };

  const submit = async () => {
    if (!pending || !checked || submitting) return;
    setSubmitting(true);
    try {
      await douyinApi.replyComment(video.id, pending.comment.cid, pending.text, true);
      onNotice("回复已提交。");
      setPending(null);
      setReplyTarget(null);
      setReplyText("");
      setChecked(false);
      await loadFirst();
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setError(message);
      onError(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="douyin-modal" role="presentation">
      <div className="douyin-modal__panel douyin-comments" role="dialog" aria-modal="true">
        <header className="douyin-comments__head">
          <div>
            <h3>评论 · {video.title}</h3>
            <p className="douyin-muted">
              共 {formatCount(page?.total ?? 0)} 条
              {page?.hasMore ? "（还有更多）" : ""}
            </p>
          </div>
          <button type="button" className="douyin-icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>

        {error && <p className="douyin-error douyin-comments__error">{error}</p>}

        <div className="douyin-comments__list">
          {loading ? (
            <p className="douyin-muted">正在读取评论…</p>
          ) : comments.length === 0 ? (
            <p className="douyin-muted">这条作品暂时没有读到评论。</p>
          ) : (
            comments.map((comment) => (
              <article key={comment.cid} className="douyin-comment">
                <div className="douyin-avatar douyin-avatar--small">
                  {comment.avatarUrl ? (
                    <img src={comment.avatarUrl} alt="" referrerPolicy="no-referrer" />
                  ) : (
                    <span>{comment.nickname.slice(0, 1)}</span>
                  )}
                </div>
                <div className="douyin-comment__body">
                  <div className="douyin-comment__meta">
                    <strong>{comment.nickname}</strong>
                    <span className="douyin-muted">{formatDateTimeFromSeconds(comment.createTime)}</span>
                  </div>
                  <p className="douyin-comment__text">{comment.text}</p>
                  <div className="douyin-comment__foot">
                    <span className="douyin-muted">赞 {formatCount(comment.diggCount)}</span>
                    {comment.replyCount > 0 && (
                      <span className="douyin-muted">回复 {formatCount(comment.replyCount)}</span>
                    )}
                    <button
                      type="button"
                      className="douyin-link"
                      onClick={() => beginReply(comment)}
                    >
                      回复
                    </button>
                  </div>
                </div>
              </article>
            ))
          )}
          {page?.hasMore && (
            <button
              type="button"
              className="douyin-button douyin-comments__more"
              onClick={() => void loadMore()}
              disabled={loadingMore}
            >
              {loadingMore ? "正在加载…" : "加载更多评论"}
            </button>
          )}
        </div>

        {pending ? (
          <div className="douyin-compose douyin-compose--confirm">
            <p className="douyin-compose__title">确认发表这条回复？</p>
            <p className="douyin-muted">
              目标作品：{video.title} · 回复 @{pending.comment.nickname}
            </p>
            <blockquote className="douyin-compose__quote">{pending.text}</blockquote>
            <p className="douyin-warning">写操作会立即提交，发布后本插件无法撤回。</p>
            <label className="douyin-check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
              />
              我已核对目标评论和回复内容
            </label>
            <div className="douyin-modal__actions">
              <button
                type="button"
                className="douyin-button"
                onClick={() => setPending(null)}
                disabled={submitting}
              >
                返回修改
              </button>
              <button
                type="button"
                className="douyin-button douyin-button--primary"
                onClick={() => void submit()}
                disabled={!checked || submitting}
              >
                {submitting ? "正在提交…" : "确认发表回复"}
              </button>
            </div>
          </div>
        ) : (
          <div className="douyin-compose">
            {replyTarget ? (
              <>
                <p className="douyin-compose__title">
                  回复 @{replyTarget.nickname}
                  <button type="button" className="douyin-link" onClick={() => setReplyTarget(null)}>
                    取消
                  </button>
                </p>
                <textarea
                  className="douyin-textarea"
                  value={replyText}
                  maxLength={500}
                  placeholder="写点什么…"
                  onChange={(event) => setReplyText(event.target.value)}
                />
                <div className="douyin-compose__foot">
                  <span className="douyin-muted">{replyText.length}/500</span>
                  <button
                    type="button"
                    className="douyin-button douyin-button--primary"
                    onClick={prepareConfirm}
                    disabled={!replyText.trim()}
                  >
                    发送回复
                  </button>
                </div>
              </>
            ) : (
              <p className="douyin-muted">点评论右侧的「回复」开始写回复；发送前会再确认一次。</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
