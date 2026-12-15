// 插件窗口：每个插件在这里有自己的一页，不再挤在设置里的插件列表。
//
// 内置插件用宿主的 React 界面渲染；第三方插件如果清单里声明了 ui，
// 就直接把插件目录里的 html 装进 iframe，插件作者可以完全用自己的技术栈。
// 卡片「设置」打开窗口时，payload 会带 `section: "settings"`：宿主插件收到
// 设置意图，第三方 HTML 则在 iframe URL 后追加 `#maltese-settings=1`。
import { useCallback, useEffect, useRef, useState } from "react";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { renderHostPlugin } from "./pluginHostRegistry";
import { requestPluginSettings } from "./pluginSettingsRequest";
import {
  DISABLED_PLUGINS_KEY,
  isLegacyDisabledMigrated,
  loadDisabledPlugins,
  mergeDisabledPlugins,
  PLUGINS_CHANGED_EVENT,
} from "../pluginCatalog";
import {
  applyInstalledCheckToWindow,
  applyPluginRemovedToWindow,
  isPluginBlockedInWindow,
  type PluginWindowPayload,
} from "./pluginWindowState";
import "./PluginWindow.css";

type PluginInfo = {
  id: string;
  name: string;
  builtin: boolean;
  ui: string | null;
};

type ActivePlugin = {
  id: string;
  section?: string | null;
};

type PluginStateEvent = {
  id?: string;
  pluginId?: string;
  state?: string;
};

const SETTINGS_HASH = "#maltese-settings=1";

/** 停用状态以 `maltese-disabled-plugins` 为准；内置插件没有停用开关，永远放行。 */
function pluginDisabled(id: string, builtin: boolean): boolean {
  return !builtin && loadDisabledPlugins().includes(id);
}

export function PluginWindow() {
  const [plugin, setPlugin] = useState<PluginWindowPayload | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [removedMessage, setRemovedMessage] = useState("");
  const [disabledIds, setDisabledIds] = useState<string[]>(loadDisabledPlugins);
  // 已收到并展示过首帧 `maltese-plugin-open` 的标记：迟到的 get_active_plugin
  // 只用于兜底，不能再覆盖当前分区（否则会把设置区刷掉或重复发设置意图）。
  const openedByEventRef = useRef<string | null>(null);
  const pluginRef = useRef<PluginWindowPayload | null>(null);
  pluginRef.current = plugin;

  const isHostPlugin = (info: { builtin: boolean; ui: string | null }) =>
    info.builtin || info.ui === "host";

  const invalidateRemovedPlugin = useCallback(() => {
    openedByEventRef.current = null;
    setPlugin(null);
    setSection(null);
    setNotice("");
    setRemovedMessage("插件已卸载，请关闭窗口或重新安装。");
  }, []);

  const syncDisabledAndVerifyInstalled = useCallback(async () => {
    const localDisabled = loadDisabledPlugins();
    if (!isTauri()) {
      setDisabledIds(localDisabled);
      return;
    }
    const rustDisabled = await invoke<string[]>("get_disabled_plugins").catch(() => null);
    if (Array.isArray(rustDisabled)) {
      setDisabledIds(
        isLegacyDisabledMigrated()
          ? rustDisabled
          : mergeDisabledPlugins(rustDisabled, localDisabled),
      );
    } else {
      setDisabledIds(localDisabled);
    }
    const current = pluginRef.current;
    if (!current) return;
    try {
      const list = await invoke<{ plugins: PluginInfo[] }>("list_plugins");
      const check = applyInstalledCheckToWindow(
        pluginRef.current,
        Array.isArray(list?.plugins) ? list.plugins.map((item) => item.id) : [],
      );
      if (check.invalidated) {
        invalidateRemovedPlugin();
      }
    } catch {
      // 列表临时读取失败时保持当前拦截状态。
    }
  }, [invalidateRemovedPlugin]);

  const resolvePlugin = useCallback(async (id: string, sectionValue: string | null) => {
    try {
      const list = await invoke<{ plugins: PluginInfo[] }>("list_plugins");
      const found = list.plugins.find((item) => item.id === id);
      if (!found) {
        invalidateRemovedPlugin();
        return;
      }
      setRemovedMessage("");
      setPlugin({
        id: found.id,
        name: found.name,
        builtin: found.builtin,
        ui: found.ui ?? null,
      });
      setSection(sectionValue);
      if (sectionValue && isHostPlugin(found) && !pluginDisabled(found.id, found.builtin)) {
        requestPluginSettings(found.id, sectionValue);
      }
    } catch {
      // 列表读不到就保持当前内容，不让窗口变空。
    }
  }, [invalidateRemovedPlugin]);

  // 停用状态是跨窗口共享的 localStorage；主窗口切换开关时同步刷新本窗口并核实安装态。
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === DISABLED_PLUGINS_KEY || event.key === null) {
        setDisabledIds(loadDisabledPlugins());
        void syncDisabledAndVerifyInstalled();
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [syncDisabledAndVerifyInstalled]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlistenOpen = listen<PluginWindowPayload>("maltese-plugin-open", (event) => {
      if (disposed) return;
      const payload = event.payload;
      openedByEventRef.current = payload.id;
      setNotice("");
      setRemovedMessage("");
      setPlugin(payload);
      const nextSection = payload.section ?? null;
      setSection(nextSection);
      setDisabledIds(loadDisabledPlugins());
      void syncDisabledAndVerifyInstalled();
      if (
        nextSection
        && isHostPlugin(payload)
        && !pluginDisabled(payload.id, payload.builtin)
      ) {
        requestPluginSettings(payload.id, nextSection);
      }
    });
    const unlistenState = listen<PluginStateEvent>("maltese-plugin-state-changed", (event) => {
      if (disposed) return;
      const payload = event.payload ?? {};
      const targetId = payload.id ?? payload.pluginId;
      if (payload.state === "removed" && targetId) {
        const next = applyPluginRemovedToWindow(pluginRef.current, targetId);
        if (next.invalidated) {
          invalidateRemovedPlugin();
        }
      }
      void syncDisabledAndVerifyInstalled();
    });
    const unlistenList = listen(PLUGINS_CHANGED_EVENT, () => {
      if (disposed) return;
      void syncDisabledAndVerifyInstalled();
    });
    // 窗口可能比 emit 晚一步创建，主动问一次当前该显示哪个插件与分区。
    void invoke<ActivePlugin | null>("get_active_plugin")
      .then((active) => {
        if (!active?.id || disposed) return;
        // 首帧事件已经展示过插件时忽略迟到快照，避免重复弹出设置区。
        if (openedByEventRef.current !== null) return;
        void resolvePlugin(active.id, active.section ?? null);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      void unlistenOpen.then((stop) => stop());
      void unlistenState.then((stop) => stop());
      void unlistenList.then((stop) => stop());
    };
  }, [invalidateRemovedPlugin, resolvePlugin, syncDisabledAndVerifyInstalled]);

  const hide = () => {
    if (!isTauri()) return;
    void getCurrentWindow().hide();
  };

  const blocked = isPluginBlockedInWindow(plugin, disabledIds);
  const hostContent = plugin && !blocked && isHostPlugin(plugin)
    ? renderHostPlugin(plugin.id, setNotice)
    : null;
  const htmlSrc = plugin && !blocked && plugin.ui && !isHostPlugin(plugin)
    ? `${convertFileSrc(plugin.ui)}${section ? SETTINGS_HASH : ""}`
    : "";

  return (
    <div className="plugin-window">
      <header className="plugin-window__head">
        <div className="plugin-window__title">
          <strong>{plugin?.name ?? "插件"}</strong>
          <span className="plugin-window__badge">{plugin?.builtin ? "内置" : "第三方"}</span>
        </div>
        <button type="button" className="plugin-window__close" onClick={hide}>
          收起
        </button>
      </header>
      <main className="plugin-window__body">
        {plugin ? (
          blocked ? (
            <p className="plugin-window__empty" role="status">
              插件已停用，请在插件中心启用。
            </p>
          ) : isHostPlugin(plugin) ? (
            hostContent ?? <p className="plugin-window__empty">这个内置插件还没有界面。</p>
          ) : htmlSrc ? (
            <iframe
              key={`${plugin.id}:${section ?? ""}`}
              className="plugin-window__frame"
              title={plugin.name}
              src={htmlSrc}
              // 不加 allow-same-origin：第三方 HTML 落在 opaque origin，读不到
              // asset.localhost 上的其它文件、也拿不到宿主 localStorage。
              sandbox="allow-scripts allow-forms allow-popups"
            />
          ) : (
            <p className="plugin-window__empty">
              这个插件没有自带界面。可以在插件中心里运行它声明的动作。
            </p>
          )
        ) : (
          <p className="plugin-window__empty" role="status">
            {removedMessage || "正在加载插件…"}
          </p>
        )}
      </main>
      {notice && (
        <footer className="plugin-window__notice" role="status">
          {notice}
        </footer>
      )}
    </div>
  );
}
