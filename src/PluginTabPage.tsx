import { useState } from "react";
import { useTranslation } from "./i18n";
import { renderHostPlugin } from "./plugins/pluginHostRegistry";

/**
 * 主面板内的动态插件页。
 *
 * 仅用于第一方 `ui: "host"` 插件；第三方 HTML 不会进主 Tab。插件被停用、
 * 卸载或目录尚未加载时由 App 负责回退，这里只处理“没有界面”的空态。
 */
export function PluginTabPage({
  pluginId,
  pluginName,
  loading = false,
}: {
  pluginId: string;
  pluginName?: string;
  loading?: boolean;
}) {
  const t = useTranslation();
  const [notice, setNotice] = useState("");
  const content = renderHostPlugin(pluginId, setNotice);
  const label = pluginName ?? pluginId;

  if (loading) {
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <p className="plugin-tab-page__empty">{t.plugins.tabLoading}</p>
      </section>
    );
  }

  if (!content) {
    return (
      <section className="plugin-tab-page" aria-label={label}>
        <p className="plugin-tab-page__empty">{t.plugins.tabEmpty}</p>
      </section>
    );
  }

  return (
    <section className="plugin-tab-page" aria-label={label}>
      {content}
      {notice && <p className="plugin-tab-page__notice" role="status">{notice}</p>}
    </section>
  );
}
