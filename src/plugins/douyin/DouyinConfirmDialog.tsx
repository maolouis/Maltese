// 通用二次确认框。抖音插件的写操作（回复、退出、移除账号）都必须经过它，
// 确认前不会调用任何后端命令。

import { useState } from "react";

export type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  action: () => Promise<void>;
};

export function ConfirmDialog({
  request,
  onCancel,
  onError,
}: {
  request: ConfirmRequest;
  onCancel: () => void;
  onError: (error: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await request.action();
      onCancel();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="douyin-modal" role="presentation">
      <div className="douyin-modal__panel douyin-confirm" role="dialog" aria-modal="true">
        <h3>{request.title}</h3>
        <p className="douyin-confirm__message">{request.message}</p>
        <div className="douyin-modal__actions">
          <button type="button" className="douyin-button" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className={`douyin-button ${request.danger ? "douyin-button--danger" : "douyin-button--primary"}`}
            onClick={() => void run()}
            disabled={busy}
          >
            {busy ? "正在执行…" : request.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
