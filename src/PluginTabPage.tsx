import { useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useTranslation } from "./i18n";
import { renderHostPlugin } from "./plugins/pluginHostRegistry";
import { usePluginSettingsRequest } from "./plugins/pluginSettingsRequest";
import { BilliardsTabPage } from "./BilliardsTabPage";
import { PLUGIN_IFRAME_CSP, PLUGIN_IFRAME_SANDBOX } from "./plugins/pluginSandbox";
import {
  getPluginIntegrityBlockedMessage,
  isPluginIntegrityBlocked,
} from "./pluginIntegrity.ts";
import { usePluginCatalog } from "./pluginCatalog";

/**
 * 主面板内的动态插件页，按插件类型三分支：
 *
 * - `billiards`：轻量设置/入口卡片，不把全屏桌面游戏塞进岛内容器；
 * - `ui: "host"`：由宿主 React 组件渲染（视频 / Orca / 关系 / 抖音）；
 * - 第三方 HTML：iframe 加载插件自带页面；设置意图只通过 URL hash 约定，
 *   宿主不承诺一定有设置面板，因此也提供一条状态/刷新说明条。
 *
 * 插件被停用、卸载或目录尚未加载时由 App 负责回退，这里只处理空态。
 */
export function PluginTabPage({
  pluginId,
  pluginName,
  pluginUi,
  pluginIntegrity,
  loading = false,
}: {
  pluginId: string;
  pluginName?: string;
  pluginUi?: string | null;
  pluginIntegrity?: string | null;
  loading?: boolean;
}) {
  const t = useTranslation();
  const catalog = usePluginCatalog();
  const [notice, setNotice] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const settingsRequest = usePluginSettingsRequest(pluginId);
  const label = pluginName ?? pluginId;
  const isHtml = Boolean(pluginUi) && pluginUi !== "host";
  const current = catalog.plugins?.find((item) => item.id === pluginId) ?? null;
  const integrityEntry = {
    builtin: current?.builtin,
    integrity: pluginIntegrity ?? current?.integrity ?? null,
    locked: current?.locked,
    trust: current?.trust,
  };
  const integrityBlocked = isPluginIntegrityBlocked(integrityEntry);

  if (loading) {
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <p className="plugin-tab-page__empty">{t.plugins.tabLoading}</p>
      </section>
    );
  }

  if (integrityBlocked) {
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <p className="plugin-tab-page__empty" role="alert">
          {getPluginIntegrityBlockedMessage(integrityEntry)}
        </p>
      </section>
    );
  }

  if (isHtml && pluginUi) {
    const hash = settingsRequest ? "#maltese-settings=1" : "";
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <iframe
          key={`${pluginId}:${settingsRequest?.nonce ?? 0}:${reloadNonce}`}
          className="plugin-tab-page__frame"
          title={label}
          src={`${convertFileSrc(pluginUi)}${hash}`}
          // 第三方 HTML 不加 allow-same-origin：页面落在 opaque origin，无法用
          // fetch 读取 asset.localhost 下的其它文件，也拿不到主壳 localStorage。
          // 经典相对 script/style/图片仍可加载；ES module（type="module"/import）
          // 与 fetch 需要同源/CORS，请内联或打包进单个 HTML。
          sandbox={PLUGIN_IFRAME_SANDBOX}
          csp={PLUGIN_IFRAME_CSP}
        />
        <div className="plugin-tab-page__bar">
          <span>第三方插件页面；设置由插件页面自行提供。</span>
          <button type="button" onClick={() => setReloadNonce((nonce) => nonce + 1)}>
            刷新页面
          </button>
        </div>
      </section>
    );
  }

  const content = pluginId === "billiards"
    ? <BilliardsTabPage />
    : renderHostPlugin(pluginId, setNotice);

  if (!content) {
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <p className="plugin-tab-page__empty">{t.plugins.tabEmpty}</p>
      </section>
    );
  }

  return (
    <section className="plugin-tab-page" aria-label={label}>
      <div className="plugin-tab-page__scroll">{content}</div>
      {notice && <p className="plugin-tab-page__notice" role="status">{notice}</p>}
    </section>
  );
}
