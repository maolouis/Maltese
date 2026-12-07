import { useState } from "react";
import { useTranslation } from "./i18n";
import { VideoAutomationPanel } from "./plugins/video/VideoAutomationPlugin";
import "./App.css";

/**
 * 视频页只承载自动刷视频面板。
 *
 * 2.0.9 起它不再内嵌插件中心：视频通过 `plugin:video-automation` 动态页签
 * 或独立插件窗口进入，插件中心只负责安装/管理/打开。
 */
export function VideoPage({ onNotice }: { onNotice?: (notice: string) => void }) {
  const [notice, setNotice] = useState("");
  const t = useTranslation();
  const reportNotice = onNotice ?? setNotice;

  return (
    <section className="plugins-page" aria-label="自动刷视频">
      <div id="video-automation-plugin" className="plugin-video-card">
        <div className="plugin-video-card__head">
          <div>
            <span className="assistant-panel__label">{t.plugins.builtin}</span>
            <strong>自动刷视频</strong>
          </div>
        </div>
        <VideoAutomationPanel onNotice={reportNotice} />
        {!onNotice && notice && <p className="video-page__notice" role="status">{notice}</p>}
      </div>
    </section>
  );
}
