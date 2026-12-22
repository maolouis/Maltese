// 作品评论区弹层。T-61 起这里只读评论、起草回复提案：
// 点「生成回复提案」只把草稿交给后端生成待确认提案，不会发评论。
// 真正的发送必须由主人在「AI 回复提案」确认卡里逐项核对并勾选确认，
// 由后端唯一写路径执行并尝试回读。

import { useEffect, useState } from "react";
import { describeDouyinError, douyinApi } from "./douyinApi";
import { formatCount, formatDateTimeFromSeconds } from "./douyinFormat";
import type { Comment, CommentPage, ReplyProposal, Video } from "./types";

export function DouyinCommentsDialog({
  video,
  onClose,
  onProposed,
  onNotice,
  onError,
}: {
  video: Video;
  onClose: () => void;
  onProposed?: (proposal: ReplyProposal) => void;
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
  const [proposing, setProposing] = useState(false);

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
  };

  const propose = async () => {
    const text = replyText.trim();
    if (!replyTarget || !text || proposing) return;
    setProposing(true);
    setError("");
    try {
      const proposal = await douyinApi.proposeReply(video.id, replyTarget.cid, text);
      setReplyTarget(null);
      setReplyText("");
      onNotice("已生成回复提案。请在「AI 回复提案」确认卡里核对并确认；确认前不会发送。");
      if (onProposed) onProposed(proposal);
      else onClose();
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setError(message);
      onError(message);
    } finally {
      setProposing(false);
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
                  {comment.replyComments && comment.replyComments.length > 0 && (
                    <ul className="douyin-comment__replies">
                      {comment.replyComments.slice(0, 3).map((reply) => (
                        <li key={reply.cid}>
                          <strong>{reply.nickname}</strong>
                          <span>：{reply.text}</span>
                        </li>
                      ))}
                    </ul>
                  )}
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

        <div className="douyin-compose">
          {replyTarget ? (
            <>
              <p className="douyin-compose__title">
                回复 @{replyTarget.nickname}
                <button
                  type="button"
                  className="douyin-link"
                  onClick={() => setReplyTarget(null)}
                  disabled={proposing}
                >
                  取消
                </button>
              </p>
              <textarea
                className="douyin-textarea"
                value={replyText}
                maxLength={500}
                placeholder="写点什么…（先生成提案，不会直接发送）"
                onChange={(event) => setReplyText(event.target.value)}
                disabled={proposing}
              />
              <p className="douyin-muted douyin-compose__hint">
                下一步只会生成待确认提案；需要到「AI 回复提案」确认卡里核对发送账号、目标评论和全文后手动确认。
              </p>
              <div className="douyin-compose__foot">
                <span className="douyin-muted">{replyText.length}/500</span>
                <button
                  type="button"
                  className="douyin-button douyin-button--primary"
                  onClick={() => void propose()}
                  disabled={!replyText.trim() || proposing}
                >
                  {proposing ? "正在生成提案…" : "生成回复提案"}
                </button>
              </div>
            </>
          ) : (
            <p className="douyin-muted">
              点评论右侧的「回复」起草；发送前会先生成提案，必须到确认卡里核对确认才会发送并回读。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}