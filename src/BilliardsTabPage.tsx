// 主 Tab 里的台球轻量卡片。
//
// 这里只提供「设置 + 开始全屏桌面台球」入口：不创建游戏画布、不跑游戏循环、
// 也不调用任何搬动桌面图标的命令；真实对局与桌面图标生命周期仍由全屏
// `Billiards` 窗口独占，避免切到 Tab 就提前搬走桌面图标。
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BilliardsSettings, BILLIARDS_PLUGIN_ID } from "./BilliardsSettings";
import {
  consumePluginSettingsRequest,
  usePluginSettingsRequest,
} from "./plugins/pluginSettingsRequest";
import "./BilliardsSettings.css";

export function BilliardsTabPage() {
  const [notice, setNotice] = useState("");
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const settingsRequest = usePluginSettingsRequest(BILLIARDS_PLUGIN_ID);

  // 卡片「设置」意图：滚动到设置卡并聚焦辅助线开关，不自动开局。
  useEffect(() => {
    if (!settingsRequest) return;
    consumePluginSettingsRequest(BILLIARDS_PLUGIN_ID, settingsRequest.nonce);
    const node = settingsRef.current;
    if (!node) return;
    node.scrollIntoView({ block: "nearest" });
    node.querySelector<HTMLElement>("button[role='switch']")?.focus();
  }, [settingsRequest]);

  const startGame = () => {
    setNotice("");
    void invoke("open_billiards_window")
      .then(() => setNotice("已打开全屏桌面台球；开始这一局后才会搬动桌面图标。"))
      .catch((error) => setNotice(`打开全屏台球失败：${String(error)}`));
  };

  return (
    <section className="billiards-tab-page" aria-label="桌面图标台球">
      <header className="billiards-tab-page__head">
        <strong>桌面图标台球</strong>
        <p>把桌面图标当成球，在独立全屏窗口里对局；主 Tab 只放设置和入口。</p>
      </header>

      <div ref={settingsRef}>
        <BilliardsSettings />
      </div>

      <div className="billiards-tab-page__start">
        <button type="button" onClick={startGame}>
          开始全屏桌面台球
        </button>
        <p>点开始才会搬动桌面图标；退出（Esc）或关窗会立即恢复原位。</p>
      </div>

      {notice && <p className="billiards-tab-page__notice" role="status">{notice}</p>}
    </section>
  );
}
