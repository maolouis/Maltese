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
  fetchRustDisabledState,
  isLegacyDisabledMigrated,
  loadDisabledPlugins,
  mergeDisabledPlugins,
  PLUGINS_CHANGED_EVENT,
} from "../pluginCatalog";
import {
  applyInstalledCheckToWindow,
  applyPluginRemovedToWindow,
  isPluginBlockedInWindow,
  resolveVerifiedPluginWindowState,
  type PluginWindowPayload,
} from "./pluginWindowState";
import { PLUGIN_IFRAME_CSP, PLUGIN_IFRAME_SANDBOX } from "./pluginSandbox";
import "./PluginWindow.css";

type PluginInfo = {
  id: string;
  name: string;
  builtin: boolean;
  ui: string | null;
  integrity?: string;
  locked?: boolean;
  trust?: string;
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

export function PluginWindow() {
  const [plugin, setPlugin] = useState<PluginWindowPayload | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [removedMessage, setRemovedMessage] = useState("");
  const [disabledIds, setDisabledIds] = useState<string[]>(loadDisabledPlugins);
  const [reloadNonce, setReloadNonce] = useState(0);
  // 已收到并展示过首帧 `maltese-plugin-open` 的标记：迟到的 get_active_plugin
  // 只用于兜底，不能再覆盖当前分区（否则会把设置区刷掉或重复发设置意图）。
  const openedByEventRef = useRef<string | null>(null);
  const pluginRef = useRef<PluginWindowPayload | null>(null);
  pluginRef.current = plugin;
  const sectionRef = useRef<string | null>(section);
  sectionRef.current = section;
  const disabledIdsRef = useRef<string[]>(disabledIds);
  disabledIdsRef.current = disabledIds;
  const openSeqRef = useRef(0);
  const disposedRef = useRef(false);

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
    const rustState = await fetchRustDisabledState();
    if (disposedRef.current) return;
    if (rustState) {
      setDisabledIds(
        rustState.migrated
          ? rustState.disabledIds
          : mergeDisabledPlugins(rustState.disabledIds, localDisabled),
      );
    } else {
      setDisabledIds((current) => mergeDisabledPlugins(current, localDisabled));
    }
    const current = pluginRef.current;
    if (!current) return;
    try {
      const list = await invoke<{ plugins: PluginInfo[] }>("list_plugins");
      if (disposedRef.current) return;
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

  // 统一打开与恢复路径：必须同时核实 list_plugins 安装态与 Rust 权威停用表，再挂载渲染或发送设置意图。
  const verifyAndOpenPlugin = useCallback(
    async (id: string, sectionValue: string | null) => {
      const seq = ++openSeqRef.current;
      try {
        const [list, rustState] = await Promise.all([
          invoke<{ plugins: PluginInfo[] }>("list_plugins"),
          fetchRustDisabledState(),
        ]);
        if (disposedRef.current || seq !== openSeqRef.current) return;
        const verified = resolveVerifiedPluginWindowState({
          targetId: id,
          section: sectionValue,
          installedPlugins: Array.isArray(list?.plugins) ? list.plugins : [],
          rustDisabledIds: rustState ? rustState.disabledIds : null,
          rustMigrated: rustState ? rustState.migrated : isLegacyDisabledMigrated(),
          localDisabledIds: loadDisabledPlugins(),
          fallbackDisabledIds: disabledIdsRef.current,
        });
        setDisabledIds(verified.disabledIds);
        if (verified.removed || !verified.plugin) {
          invalidateRemovedPlugin();
          return;
        }
        setRemovedMessage("");
        setPlugin(verified.plugin);
        setSection(sectionValue);
        if (verified.shouldRequestSettings && sectionValue) {
          requestPluginSettings(verified.plugin.id, sectionValue);
        }
      } catch {
        // 无法读取插件目录时不放行未校验插件，同步保留已知拦截名单。
        if (disposedRef.current || seq !== openSeqRef.current) return;
        const rustState = await fetchRustDisabledState();
        if (disposedRef.current || seq !== openSeqRef.current) return;
        if (rustState) {
          setDisabledIds(
            rustState.migrated
              ? rustState.disabledIds
              : mergeDisabledPlugins(rustState.disabledIds, loadDisabledPlugins()),
          );
        }
      }
    },
    [invalidateRemovedPlugin],
  );

  // 停用状态是跨窗口共享的 localStorage；主窗口切换开关时同步刷新本窗口并核实安装态。
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === DISABLED_PLUGINS_KEY || event.key === null) {
        setDisabledIds((current) => mergeDisabledPlugins(current, loadDisabledPlugins()));
        void syncDisabledAndVerifyInstalled();
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [syncDisabledAndVerifyInstalled]);

  useEffect(() => {
    if (!isTauri()) return;
    disposedRef.current = false;
    const unlistenOpen = listen<PluginWindowPayload>("maltese-plugin-open", (event) => {
      if (disposedRef.current) return;
      const payload = event.payload;
      openedByEventRef.current = payload.id;
      setNotice("");
      setRemovedMessage("");
      // 先清空旧插件对象避免在异步核实期间闪挂未授权界面，等核实安装与 Rust 停用表后再挂载。
      setPlugin(null);
      setSection(null);
      void verifyAndOpenPlugin(payload.id, payload.section ?? null);
    });
    const unlistenState = listen<PluginStateEvent>("maltese-plugin-state-changed", (event) => {
      if (disposedRef.current) return;
      const payload = event.payload ?? {};
      const targetId = payload.id ?? payload.pluginId;
      if (payload.state === "removed" && targetId) {
        openSeqRef.current += 1;
        const next = applyPluginRemovedToWindow(pluginRef.current, targetId);
        if (next.invalidated) {
          invalidateRemovedPlugin();
        }
      }
      if (payload.state === "upgraded" && targetId && pluginRef.current?.id === targetId) {
        // 升级替换插件目录后旧 iframe 仍指向旧文件；重挂 iframe 并重新核实清单。
        setReloadNonce((nonce) => nonce + 1);
        void verifyAndOpenPlugin(targetId, sectionRef.current);
      }
      void syncDisabledAndVerifyInstalled();
    });
    const unlistenList = listen(PLUGINS_CHANGED_EVENT, () => {
      if (disposedRef.current) return;
      void syncDisabledAndVerifyInstalled();
    });
    // 窗口可能比 emit 晚一步创建（或进程内 WebView 重载），主动问一次当前该显示哪个插件与分区。
    void invoke<ActivePlugin | null>("get_active_plugin")
      .then((active) => {
        if (!active?.id || disposedRef.current) return;
        // 首帧事件已经展示过插件时忽略迟到快照，避免重复弹出设置区。
        if (openedByEventRef.current !== null) return;
        void verifyAndOpenPlugin(active.id, active.section ?? null);
      })
      .catch(() => undefined);
    return () => {
      disposedRef.current = true;
      void unlistenOpen.then((stop) => stop());
      void unlistenState.then((stop) => stop());
      void unlistenList.then((stop) => stop());
    };
  }, [invalidateRemovedPlugin, syncDisabledAndVerifyInstalled, verifyAndOpenPlugin]);

  const hide = () => {
    if (!isTauri()) return;
    window.dispatchEvent(new Event("maltese-plugin-hide"));
    void getCurrentWindow().hide();
  };

  const blocked = isPluginBlockedInWindow(plugin, disabledIds);
  const integrityBlocked = Boolean(
    plugin && !plugin.builtin && plugin.integrity && plugin.integrity !== "ok",
  );
  const hostContent = plugin && !blocked && !integrityBlocked && isHostPlugin(plugin)
    ? renderHostPlugin(plugin.id, setNotice)
    : null;
  const htmlSrc = plugin && !blocked && !integrityBlocked && plugin.ui && !isHostPlugin(plugin)
    ? `${convertFileSrc(plugin.ui)}${section ? SETTINGS_HASH : ""}`
    : "";

  return (
    <div className="plugin-window">
      <header className="plugin-window__head">
        <div className="plugin-window__title">
          <strong>{plugin?.name ?? "插件"}</strong>
          <span className="plugin-window__badge">
            {plugin?.locked || plugin?.trust === "preset" ? "预置" : plugin?.builtin ? "内置" : "第三方"}
          </span>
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
          ) : integrityBlocked ? (
            <p className="plugin-window__empty" role="status">
              {plugin.locked || plugin.trust === "preset"
                ? "预置插件文件与发行基线不一致，请修复或重新安装应用（无需手动安装插件 zip）。"
                : "插件文件校验异常，请在插件中心重新安装或升级。"}
            </p>
          ) : isHostPlugin(plugin) ? (
            hostContent ?? <p className="plugin-window__empty">这个内置插件还没有界面。</p>
          ) : htmlSrc ? (
            <iframe
              key={`${plugin.id}:${section ?? ""}:${reloadNonce}`}
              className="plugin-window__frame"
              title={plugin.name}
              src={htmlSrc}
              // 不加 allow-same-origin：第三方 HTML 落在 opaque origin，读不到
              // asset.localhost 上的其它文件、也拿不到宿主 localStorage；
              // 共享 CSP 禁网并禁止嵌套其它 frame。
              sandbox={PLUGIN_IFRAME_SANDBOX}
              csp={PLUGIN_IFRAME_CSP}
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
