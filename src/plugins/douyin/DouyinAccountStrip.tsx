// 多账号列表。只展示本地保存的公开资料；切换账号必须重新扫码，
// 因为 CLI 单实例只有一份登录态，凭据保存在 Windows 注册表 + DPAPI。

import { formatDateTimeFromSeconds } from "./douyinFormat";
import type { AccountView } from "./types";

export function DouyinAccountStrip({
  view,
  busy,
  onAdd,
  onSwitch,
  onForget,
}: {
  view: AccountView | null;
  busy: string | null;
  onAdd: () => void;
  onSwitch: (openId: string) => void;
  onForget: (openId: string) => void;
}) {
  const accounts = view?.accounts ?? [];
  const activeOpenId = view?.activeOpenId ?? null;

  return (
    <section className="douyin-card douyin-accounts">
      <header className="douyin-card__head">
        <div>
          <h2>账号</h2>
          <p className="douyin-muted">切换账号 = 退出当前登录 + 重新扫码；只保存公开资料，不保存 token。</p>
        </div>
        <button
          type="button"
          className="douyin-button"
          onClick={onAdd}
          disabled={busy === "login"}
        >
          添加账号
        </button>
      </header>

      {accounts.length === 0 ? (
        <p className="douyin-empty">还没有保存的账号。登录成功后会自动记录昵称、头像和抖音号。</p>
      ) : (
        <ul className="douyin-accounts__list">
          {accounts.map((account) => {
            const active = account.openId === activeOpenId;
            return (
              <li key={account.openId} className="douyin-accounts__row">
                <div className="douyin-avatar douyin-avatar--tiny">
                  {account.avatarUrl ? (
                    <img src={account.avatarUrl} alt="" referrerPolicy="no-referrer" />
                  ) : (
                    <span>{account.nickname.slice(0, 1)}</span>
                  )}
                </div>
                <div className="douyin-accounts__info">
                  <div className="douyin-accounts__name">
                    <strong>{account.nickname}</strong>
                    {active && <span className="douyin-badge douyin-badge--active">当前</span>}
                  </div>
                  <span className="douyin-muted">
                    {account.uniqueId ? `抖音号 ${account.uniqueId}` : account.shortId ? `短 ID ${account.shortId}` : "抖音号未知"}
                    {" · "}
                    最近登录 {formatDateTimeFromSeconds(account.lastLoginAt)}
                  </span>
                </div>
                <div className="douyin-accounts__actions">
                  <button
                    type="button"
                    className="douyin-button"
                    onClick={() => onSwitch(account.openId)}
                    disabled={active || busy === "login"}
                  >
                    切换
                  </button>
                  <button
                    type="button"
                    className="douyin-button douyin-button--ghost"
                    onClick={() => onForget(account.openId)}
                    disabled={active}
                    title={active ? "当前使用中的账号不能移除记录" : "只删除本机账号记录"}
                  >
                    忘记
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
