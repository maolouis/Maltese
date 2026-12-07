// T-43：全局「恢复默认设置」的二次确认弹窗。
//
// 主界面 LayoutEditor 与独立 SettingsWindow 共用同一份 UI，避免两处各写一套。
// 确认后的动作由调用方负责：除了恢复外观/布局，还必须调用 resetLocalChatConfig()
// 把聊天配置写回豆包 CLI 默认并清空聊天 API Key（聊天历史保留）。

import { useState } from "react";
import { createPortal } from "react-dom";
import { RefreshCcw } from "lucide-react";
import { useTranslation } from "./i18n";
import "./ResetSettingsConfirm.css";

/** 全局「恢复默认设置」按钮：按钮 + 二次确认弹窗一体，避免各页面重复接线。 */
export function ResetSettingsButton({
  title,
  onReset,
}: {
  title: string;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="reset-button"
        type="button"
        title={title}
        aria-label={title}
        onClick={() => setOpen(true)}
      >
        <RefreshCcw size={15} strokeWidth={2.2} />
      </button>
      <ResetSettingsConfirm
        open={open}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setOpen(false);
          onReset();
        }}
      />
    </>
  );
}

export function ResetSettingsConfirm({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslation();
  if (!open) return null;
  // 主界面外壳带 transform: scale()，fixed 会被限制在外壳坐标系；用 portal 挂到 body 才真覆盖窗口。
  return createPortal(
    <div
      className="reset-settings-confirm"
      role="dialog"
      aria-modal="true"
      aria-label={t.settings.resetConfirm.title}
    >
      <div
        className="reset-settings-confirm__backdrop"
        role="presentation"
        onClick={onCancel}
      />
      <div className="reset-settings-confirm__panel">
        <h3 className="reset-settings-confirm__title">{t.settings.resetConfirm.title}</h3>
        <p className="reset-settings-confirm__body">{t.settings.resetConfirm.body}</p>
        <div className="reset-settings-confirm__actions">
          <button
            type="button"
            className="reset-settings-confirm__cancel"
            onClick={onCancel}
          >
            {t.settings.resetConfirm.cancel}
          </button>
          <button
            type="button"
            className="reset-settings-confirm__ok"
            onClick={onConfirm}
          >
            {t.settings.resetConfirm.confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
