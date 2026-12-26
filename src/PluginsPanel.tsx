import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { isPluginSupportedOnPlatform } from "./platformCapabilities.ts";
import { useTranslation } from "./i18n";
import {
  refreshPluginCatalog,
  isLegacyDisabledMigrated,
  markLegacyDisabledMigrated,
  mergeDisabledPlugins,
  readLegacyDisabledPlugins,
  setPluginDisabled,
  forgetPluginDisabled,
  notifyPluginsChanged,
  subscribePluginCatalog,
  getPluginCatalogSnapshot,
  type PluginAction,
  type PluginInfo,
  type PluginPackagePreview,
} from "./pluginCatalog";
import {
  forgetPluginTabPreference,
  isTabVisible,
  pluginTabId,
  setTabVisibility,
  subscribeTabPreferences,
  getTabPreferencesSnapshot,
} from "./tabPreferences";
import { clearPluginUiSettings } from "./plugins/pluginSettingsStore";
import { requestPluginSettings } from "./plugins/pluginSettingsRequest";
import { PluginInstallDialog } from "./plugins/PluginInstallDialog";
import { describePluginError } from "./plugins/pluginErrors";
import { isPluginIntegrityBlocked, isPresetPluginEntry } from "./pluginIntegrity.ts";
import "./PluginsPanel.css";

/**
 * 说明浮层的状态。
 *
 * `anchor` 是打开它的那张卡片：点击卡片外部时据此判断「是不是还在卡片里」，
 * 所以点「说明」按钮或卡片主体都算内部，不会先关再开。
 */
type HelpState = {
  plugin: PluginInfo;
  anchor: HTMLElement;
  left: number;
  top: number;
  width: number;
  placement: "below" | "above";
  maxHeight: number;
};

const BILLIARDS_PLUGIN_ID = "billiards";

const HELP_WIDTH = 320;
const HELP_MARGIN = 8;
const HELP_GAP = 8;
const HELP_MAX_HEIGHT = 320;
const HELP_MIN_HEIGHT = 96;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 计算说明浮层的位置。
 *
 * 策略：水平锚定卡片左侧并夹取到视口内；垂直方向优先放到卡片**下方**，
 * 这样不会盖住卡片右侧的「打开 / 安装 / 删除」按钮。下方空间不足时改到卡片
 * 上方；两侧都很窄时选空间大的一侧，并压缩浮层高度（内部可滚动）。
 */
function layoutHelp(anchor: HTMLElement): Omit<HelpState, "plugin" | "anchor"> {
  const rect = anchor.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.max(
    180,
    Math.min(HELP_WIDTH, viewportWidth - HELP_MARGIN * 2),
  );
  const left = Math.max(
    HELP_MARGIN,
    Math.min(rect.left, viewportWidth - width - HELP_MARGIN),
  );

  const spaceBelow = viewportHeight - rect.bottom - HELP_GAP - HELP_MARGIN;
  const spaceAbove = rect.top - HELP_GAP - HELP_MARGIN;
  // 下方至少能放下 180px 才优先下方，否则比较两侧空间。
  const placement: "below" | "above" =
    spaceBelow >= 180 || spaceBelow >= spaceAbove ? "below" : "above";
  const available = Math.max(
    HELP_MIN_HEIGHT,
    placement === "below" ? spaceBelow : spaceAbove,
  );
  const maxHeight = Math.min(HELP_MAX_HEIGHT, available);
  // 下方从卡片底边开始、上方从卡片顶边往上，两个方向都不会压到卡片本身。
  const top =
    placement === "below"
      ? rect.bottom + HELP_GAP
      : Math.max(HELP_MARGIN, rect.top - HELP_GAP - maxHeight);

  return { left, top, width, placement, maxHeight };
}

export function PluginsPanel() {
  const t = useTranslation();
  const catalog = useSyncExternalStore(
    subscribePluginCatalog,
    getPluginCatalogSnapshot,
    getPluginCatalogSnapshot,
  );
  const tabPreferences = useSyncExternalStore(
    subscribeTabPreferences,
    getTabPreferencesSnapshot,
    getTabPreferencesSnapshot,
  );
  const [installPath, setInstallPath] = useState("");
  const [installing, setInstalling] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [removeArmed, setRemoveArmed] = useState("");
  const [removeDataDelete, setRemoveDataDelete] = useState(true);
  const [removeDataSize, setRemoveDataSize] = useState<number | null>(null);
  const [pendingPackage, setPendingPackage] = useState<{ preview: PluginPackagePreview } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [consentChecked, setConsentChecked] = useState(false);
  const [allowDowngradeChecked, setAllowDowngradeChecked] = useState(false);
  const [notice, setNotice] = useState("");
  const [help, setHelp] = useState<HelpState | null>(null);
  const helpRef = useRef<HTMLElement | null>(null);

  const refresh = useCallback(async () => {
    await refreshPluginCatalog();
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!removeArmed) {
      setRemoveDataSize(null);
      setRemoveDataDelete(true);
      return;
    }
    const timer = window.setTimeout(() => setRemoveArmed(""), 4000);
    return () => window.clearTimeout(timer);
  }, [removeArmed]);

  // 打开说明后：点击浮层和卡片以外的任何地方、按 Esc、滚动或缩放窗口都会收起。
  useEffect(() => {
    if (!help) return;
    const anchor = help.anchor;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (helpRef.current?.contains(target)) return;
      if (anchor.contains(target)) return;
      setHelp(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setHelp(null);
    };
    const handleScroll = (event: Event) => {
      // 浮层自己滚动时不收起，只处理外部的滚动。
      const target = event.target as Node | null;
      if (target && helpRef.current?.contains(target)) return;
      setHelp(null);
    };
    const handleResize = () => setHelp(null);

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [help]);

  const openPlugin = async (plugin: PluginInfo) => {
    setNotice("");
    // 停用状态必须真正拦住入口，不能只把卡片置灰；插件窗口也不应绕过。
    if (!plugin.builtin && catalog.disabledIds.includes(plugin.id)) {
      setNotice(`${plugin.name} 已停用，请先在插件中心启用。`);
      return;
    }
    try {
      // 台球是覆盖整个桌面的独立窗口，不走普通插件窗口。
      if (plugin.id === BILLIARDS_PLUGIN_ID) {
        await invoke("open_billiards_window");
        return;
      }
      await invoke("open_plugin_window", { id: plugin.id });
    } catch (error) {
      setNotice(`打开失败：${describePluginError(t, error)}`);
    }
  };

  const openInstallDialog = async (preview: PluginPackagePreview) => {
    setPendingPackage({ preview });
    setConsentChecked(false);
    setAllowDowngradeChecked(false);
  };

  const install = async () => {
    const source = installPath.trim();
    if (!source || installing) return;
    setInstalling(true);
    setNotice("");
    try {
      // T-49：安装/升级前先由后端在隔离目录校验并返回清单摘要与权限差异，
      // 用户在确认弹窗看过能力后才真正落盘。
      const preview = await invoke<PluginPackagePreview>("preview_plugin_package", { source });
      await openInstallDialog(preview);
    } catch (error) {
      setNotice(t.plugins.installFailed + describePluginError(t, error));
    } finally {
      setInstalling(false);
    }
  };

  const confirmPendingPackage = async () => {
    if (!pendingPackage || confirming) return;
    const preview = pendingPackage.preview;
    const source = installPath.trim();
    if (!source) {
      setPendingPackage(null);
      return;
    }
    if (preview.existingInstalled && preview.nextAction === "blocked") return;
    setConfirming(true);
    setNotice("");
    const upgrading = preview.existingInstalled;
    try {
      if (!upgrading) {
        const plugin = await invoke<PluginInfo>("install_plugin", { source });
        setInstallPath("");
        setNotice(t.plugins.installed(plugin.name));
      } else {
        const plugin = await invoke<PluginInfo>("upgrade_plugin", {
          source,
          options: {
            allowDowngrade: preview.nextAction === "downgrade" && allowDowngradeChecked,
            repair: preview.nextAction === "repair",
            acceptPermissionChanges: preview.requiresConsent ? consentChecked : false,
          },
        });
        setInstallPath("");
        setNotice(t.plugins.upgraded(plugin.name, plugin.version));
      }
      setPendingPackage(null);
      notifyPluginsChanged();
      await refresh();
    } catch (error) {
      const prefix = upgrading ? t.plugins.upgradeFailed : t.plugins.installFailed;
      setPendingPackage(null);
      setNotice(prefix + describePluginError(t, error));
      await refresh();
    } finally {
      setConfirming(false);
    }
  };

  const remove = async (plugin: PluginInfo) => {
    if (plugin.builtin || plugin.locked) return;
    if (removeArmed !== plugin.id) {
      setRemoveArmed(plugin.id);
      setRemoveDataDelete(true);
      setRemoveDataSize(null);
      void invoke<number>("plugin_data_size", { id: plugin.id })
        .then((size) => {
          if (typeof size === "number") setRemoveDataSize(size);
        })
        .catch(() => undefined);
      return;
    }
    const deleteData = removeDataDelete;
    setRemoveArmed("");
    // 卸载执行期间保持原停用状态；只有目录卸载确认发生后再清理重装默认标记。
    try {
      await invoke("remove_plugin", { id: plugin.id, deleteData });
      // 卸载后清掉 Tab 显隐、lastPage、插件 UI 偏好和停用标记：重装默认隐藏且启用，
      // 不会残留可见页签，也不会继承上一次的“已停用”或旧设置。
      forgetPluginTabPreference(plugin.id);
      clearPluginUiSettings(plugin.id);
      const forgetResult = forgetPluginDisabled(plugin.id);
      setNotice(
        forgetResult.ok
          ? `${plugin.name} 已卸载`
          : `${plugin.name} 已卸载，但本地停用清理失败（${forgetResult.error}）`,
      );
      notifyPluginsChanged();
      await refresh();
    } catch (error) {
      const message = String(error);
      if (message.includes("插件目录已删除")) {
        forgetPluginTabPreference(plugin.id);
        clearPluginUiSettings(plugin.id);
        const forgetResult = forgetPluginDisabled(plugin.id);
        notifyPluginsChanged();
        await refresh();
        setNotice(
          forgetResult.ok
            ? message
            : `${message}；本地停用清理失败（${forgetResult.error}）`,
        );
        return;
      }
      setNotice(describePluginError(t, error));
    }
  };

  const toggle = async (plugin: PluginInfo) => {
    if (plugin.builtin) return;
    const wasDisabled = catalog.disabledIds.includes(plugin.id);
    const legacyRead = readLegacyDisabledPlugins();
    const localSave = setPluginDisabled(plugin.id, !catalog.disabledIds.includes(plugin.id));
    const shouldFinalizeMigration =
      !catalog.fallbackProfile && legacyRead.ok && localSave.ok && !isLegacyDisabledMigrated();
    const nextDisabledIds = wasDisabled
      ? legacyRead.ids.filter((item) => item !== plugin.id)
      : mergeDisabledPlugins(legacyRead.ids, [plugin.id]);
    try {
      await invoke("set_plugin_enabled", {
        id: plugin.id,
        enabled: wasDisabled,
        ...(shouldFinalizeMigration
          ? { disabledIds: nextDisabledIds, finalizeMigration: true }
          : { finalizeMigration: false }),
      });
      const warnings: string[] = [];
      if (!localSave.ok) {
        warnings.push(`本地存储写入失败（${localSave.error}）`);
      }
      if (shouldFinalizeMigration) {
        const markResult = markLegacyDisabledMigrated();
        if (!markResult.ok) {
          warnings.push(`迁移标记写入失败（${markResult.error}）`);
        }
      }
      if (warnings.length > 0) {
        setNotice(`状态已同步到桌面端，但${warnings.join("；")}`);
      }
      notifyPluginsChanged();
      await refresh();
    } catch (error) {
      // 同步失败时回滚本地停用标记，保证主窗与固定窗状态一致。
      const rollback = setPluginDisabled(plugin.id, wasDisabled);
      setNotice(
        rollback.ok
          ? `同步插件状态失败：${describePluginError(t, error)}`
          : `同步插件状态失败：${describePluginError(t, error)}；本地回滚也失败（${rollback.error}）`,
      );
    }
  };

  const pinPlugin = async (plugin: PluginInfo) => {
    if (catalog.disabledIds.includes(plugin.id)) {
      setNotice(`${plugin.name} 已停用，请先启用插件。`);
      return;
    }
    try {
      await invoke("pin_page_to_desktop", { page: `plugin:${plugin.id}` });
      setNotice(`${plugin.name} 已固定到桌面`);
    } catch (error) {
      setNotice(`固定失败：${describePluginError(t, error)}`);
    }
  };

  const toggleTab = (plugin: PluginInfo, visible: boolean) => {
    setTabVisibility(pluginTabId(plugin.id), visible);
    setNotice(visible ? t.plugins.tabShown(plugin.name) : t.plugins.tabHidden(plugin.name));
  };

  /**
   * 卡片「设置」入口：按插件类型和当前 Tab 可见性分派。
   *
   * 宿主四插件与第三方 HTML 在 Tab 可见时走设置意图 + 动态 Tab，隐藏时走独立
   * 插件窗口；台球 Tab 可见时进轻量台球页，隐藏时打开全屏窗口的设置区（不 start）。
   */
  const openSettings = (plugin: PluginInfo, tabVisible: boolean, disabled: boolean) => {
    setNotice("");
    if (!plugin.ui) {
      setNotice(t.plugins.settingsNoUi);
      return;
    }
    if (disabled) {
      setNotice(t.plugins.settingsDisabled);
      return;
    }
    const tabId = pluginTabId(plugin.id);
    const failed = (error: unknown) => setNotice(`打开设置失败：${describePluginError(t, error)}`);
    try {
      if (plugin.id === BILLIARDS_PLUGIN_ID) {
        if (tabVisible) {
          requestPluginSettings(plugin.id, "settings");
          void emit("maltese-open-page", { page: tabId }).catch(failed);
        } else {
          void invoke("open_billiards_window", { section: "settings" }).catch(failed);
        }
      } else if (tabVisible) {
        requestPluginSettings(plugin.id, "settings");
        void emit("maltese-open-page", { page: tabId }).catch(failed);
      } else {
        void invoke("open_plugin_window", { id: plugin.id, section: "settings" }).catch(failed);
      }
      setNotice(t.plugins.settingsOpened(plugin.name));
    } catch (error) {
      failed(error);
    }
  };

  const run = async (plugin: PluginInfo, action: PluginAction) => {
    const key = `${plugin.id}:${action.id}`;
    if (busyAction) return;
    setBusyAction(key);
    setNotice("");
    try {
      await invoke("run_plugin_action", { id: plugin.id, actionId: action.id });
      setNotice(`${plugin.name} · ${action.label} 已启动`);
    } catch (error) {
      setNotice(`${plugin.name} · ${action.label} 启动失败：${describePluginError(t, error)}`);
    } finally {
      setBusyAction("");
    }
  };

  // 点击同一张卡片（主体或「?」按钮）打开，再次点击关闭。
  const toggleHelp = useCallback((plugin: PluginInfo, anchor: HTMLElement) => {
    setHelp((current) =>
      current?.plugin.id === plugin.id
        ? null
        : { plugin, anchor, ...layoutHelp(anchor) },
    );
  }, []);

  const handleCardClick = (
    plugin: PluginInfo,
    event: ReactMouseEvent<HTMLElement>,
  ) => {
    // 卡片里的按钮自己处理点击；点「?」以外的按钮时顺手收起说明。
    const target = event.target;
    const button = target instanceof Element ? target.closest("button") : null;
    if (button) {
      if (!button.classList.contains("plugin-card__help-toggle")) setHelp(null);
      return;
    }
    toggleHelp(plugin, event.currentTarget);
  };

  const handleCardKeyDown = (
    plugin: PluginInfo,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => {
    // 只有卡片本身获得焦点时响应；卡片内按钮的 Enter/Space 交给按钮自己。
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    event.preventDefault();
    toggleHelp(plugin, event.currentTarget);
  };

  // 旧版 relationship 已由邀请制 relation 取代，插件中心不再暴露，避免双关系入口。
  const plugins = (catalog.plugins ?? []).filter((plugin) => plugin.id !== "relationship" && isPluginSupportedOnPlatform(plugin.id));
  const external = plugins.filter((plugin) => !plugin.builtin);
  const helpPlugin = help
    ? plugins.find((plugin) => plugin.id === help.plugin.id) ?? help.plugin
    : null;

  return (
    <section className="plugins-panel" aria-label={t.plugins.title}>
      <div className="plugins-panel__head">
        <h2 className="plugins-panel__title">{t.plugins.title}</h2>
        <div className="plugins-panel__head-actions">
          <button type="button" onClick={() => void invoke("open_plugins_directory").catch((error) => setNotice(String(error)))}>
            {t.plugins.openDirectory}
          </button>
          <button type="button" onClick={() => void refresh()}>
            {t.plugins.refresh}
          </button>
        </div>
      </div>

      <div className="plugins-panel__install">
        <input
          value={installPath}
          onChange={(event) => setInstallPath(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void install();
          }}
          placeholder={t.plugins.installPlaceholder}
          spellCheck={false}
        />
        <button type="button" disabled={installing || !installPath.trim()} onClick={() => void install()}>
          {installing ? t.plugins.running : t.plugins.install}
        </button>
      </div>

      {notice && <p className="plugins-panel__notice" role="status">{notice}</p>}
      {catalog.disabledError && (
        <p className="plugins-panel__notice plugins-panel__notice--warn" role="status">
          {catalog.disabledError}
        </p>
      )}
      {catalog.errors.map((error) => (
        <p className="plugins-panel__notice plugins-panel__notice--warn" key={error}>{error}</p>
      ))}

      <div className="plugins-panel__list">
        {plugins.map((plugin) => {
          const isDisabled = !plugin.builtin && catalog.disabledIds.includes(plugin.id);
          // 预置插件 locked=true：可停用/启用，但不可卸载（后端 remove_plugin 同样拒绝）。
          const canToggle = !plugin.builtin;
          const canRemove = !plugin.builtin && !plugin.locked;
          const isPreset = isPresetPluginEntry(plugin);
          const integrityBlocked = isPluginIntegrityBlocked(plugin);
          const integrityBlockHint = isPreset
            ? t.plugins.presetIntegrityBlockedHint
            : t.plugins.integrityBlockedHint;
          const integrityHint =
            plugin.integrity === "modified"
              ? t.plugins.integrityModified
              : plugin.integrity === "missing"
                ? t.plugins.integrityMissing
                : isPreset
                  ? t.plugins.integrityModified
                  : t.plugins.integrityUnknown;
          // 只要清单声明了界面（host 或第三方 HTML）就能进主 Tab / 打开设置；
          // 纯 CLI/动作插件两个快捷动作都禁用并给出原因。
          const hasUi = typeof plugin.ui === "string" && plugin.ui.trim().length > 0;
          const tabActionDisabled = !hasUi || isDisabled || integrityBlocked;
          const settingsDisabled = !hasUi || isDisabled || integrityBlocked;
          const tabVisible = isTabVisible(tabPreferences, pluginTabId(plugin.id), "plugin");
          const helpOpen = help?.plugin.id === plugin.id;
          return (
            <article
              className={`plugin-card${isDisabled ? " plugin-card--disabled" : ""}${helpOpen ? " plugin-card--help-open" : ""}`}
              key={plugin.id}
              tabIndex={0}
              role="group"
              aria-expanded={helpOpen}
              aria-label={`${plugin.name}：按 Enter 或空格查看说明`}
              onClick={(event) => handleCardClick(plugin, event)}
              onKeyDown={(event) => handleCardKeyDown(plugin, event)}
            >
              <div className="plugin-card__quick-actions" role="group" aria-label={`${plugin.name}：${t.plugins.quickActions}`}>
                <button
                  type="button"
                  className={`plugin-card__quick-tab${tabVisible ? " plugin-card__quick-tab--active" : ""}`}
                  aria-pressed={tabVisible}
                  aria-label={`${plugin.name}：${tabVisible ? t.plugins.removeFromTabs : t.plugins.addToTabs}`}
                  title={!hasUi ? t.plugins.tabNoUi : integrityBlocked ? integrityBlockHint : isDisabled ? t.plugins.settingsDisabled : t.plugins.tabToggleHint}
                  disabled={tabActionDisabled}
                  onClick={() => toggleTab(plugin, !tabVisible)}
                >
                  {tabVisible ? t.plugins.removeFromTabs : t.plugins.addToTabs}
                </button>
                <button
                  type="button"
                  className="plugin-card__quick-settings"
                  aria-label={`${plugin.name}：${t.plugins.openSettings}`}
                  title={!hasUi ? t.plugins.settingsNoUi : integrityBlocked ? integrityBlockHint : isDisabled ? t.plugins.settingsDisabled : t.plugins.openSettings}
                  disabled={settingsDisabled}
                  onClick={() => openSettings(plugin, tabVisible, isDisabled)}
                >
                  {t.plugins.openSettings}
                </button>
              </div>
              <div className="plugin-card__main">
                <strong className="plugin-card__name">{plugin.name}</strong>
                <span className="plugin-card__badge">
                  {plugin.builtin ? t.plugins.builtin : isPreset ? "预置" : `v${plugin.version || "0.0.0"}`}
                </span>
                {!plugin.builtin && plugin.trust && !isPreset && (
                  <span
                    className="plugin-card__badge plugin-card__badge--muted plugin-card__badge--trust"
                    title={plugin.trust === "official" ? t.plugins.dialogTrustOfficial : t.plugins.dialogTrustLocal}
                  >
                    {plugin.trust === "official" ? t.plugins.trustOfficial : t.plugins.trustLocal}
                  </span>
                )}
                {isDisabled && <span className="plugin-card__badge plugin-card__badge--muted">{t.plugins.disabled}</span>}
                {integrityBlocked && (
                  <span
                    className="plugin-card__badge plugin-card__badge--danger"
                    title={integrityBlockHint}
                  >
                    {integrityHint}
                  </span>
                )}
                {plugin.capabilities.includes("process") && (
                  <span className="plugin-card__badge plugin-card__badge--muted" title="此插件可启动本机进程">进程权限</span>
                )}
                <button
                  type="button"
                  className="plugin-card__help-toggle"
                  aria-expanded={helpOpen}
                  aria-controls={`plugin-help-${plugin.id}`}
                  aria-label={helpOpen ? "收起说明" : "查看说明"}
                  title={helpOpen ? "收起说明" : "查看说明"}
                  onClick={(event) => {
                    const card = event.currentTarget.closest(".plugin-card");
                    if (card instanceof HTMLElement) toggleHelp(plugin, card);
                  }}
                >
                  ?
                </button>
              </div>
              <div className="plugin-card__actions">
                {integrityBlocked ? (
                  <button
                    type="button"
                    className="plugin-card__primary"
                    disabled
                    title={integrityBlockHint}
                    onClick={() => void openPlugin(plugin)}
                  >
                    {t.plugins.open}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="plugin-card__primary"
                    disabled={isDisabled}
                    title={isDisabled ? "插件已停用，先在插件中心启用" : undefined}
                    onClick={() => void openPlugin(plugin)}
                  >
                    {t.plugins.open}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!hasUi || isDisabled || integrityBlocked}
                  title={
                    !hasUi
                      ? "插件没有可嵌入界面"
                      : integrityBlocked
                        ? integrityBlockHint
                        : isDisabled
                          ? "插件已停用"
                          : "固定到桌面"
                  }
                  onClick={() => void pinPlugin(plugin)}
                >
                  固定到桌面
                </button>
                {plugin.actions.map((action) => (
                  <button
                    type="button"
                    key={action.id}
                    title={
                      integrityBlocked
                        ? integrityBlockHint
                        : action.description || action.command
                    }
                    disabled={isDisabled || integrityBlocked || Boolean(busyAction)}
                    onClick={() => void run(plugin, action)}
                  >
                    {busyAction === `${plugin.id}:${action.id}` ? t.plugins.running : action.label}
                  </button>
                ))}
                {canToggle && (
                  <button type="button" disabled={Boolean(busyAction)} onClick={() => void toggle(plugin)}>
                    {isDisabled ? t.plugins.enable : t.plugins.disable}
                  </button>
                )}
                {canRemove && (
                  <button
                    type="button"
                    className={removeArmed === plugin.id ? "plugin-card__danger plugin-card__danger--armed" : "plugin-card__danger"}
                    onClick={() => void remove(plugin)}
                  >
                    {removeArmed === plugin.id ? t.plugins.removeConfirm : t.plugins.remove}
                  </button>
                )}
                {canRemove && removeArmed === plugin.id && (
                  <label
                    className="plugin-card__delete-data"
                    title={t.plugins.removeDataHint}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      checked={removeDataDelete}
                      onChange={(event) => setRemoveDataDelete(event.currentTarget.checked)}
                    />
                    <span>
                      {t.plugins.removeDataLabel(
                        removeDataSize === null ? "…" : formatBytes(removeDataSize),
                      )}
                    </span>
                  </label>
                )}
              </div>
            </article>
          );
        })}
        {external.length === 0 && (
          <div className="plugins-panel__empty">
            <strong>{t.plugins.empty}</strong>
          </div>
        )}
      </div>

      {pendingPackage && createPortal(
        <PluginInstallDialog
          preview={pendingPackage.preview}
          consentChecked={consentChecked}
          allowDowngradeChecked={allowDowngradeChecked}
          busy={confirming}
          onConsentChange={setConsentChecked}
          onAllowDowngradeChange={setAllowDowngradeChecked}
          onCancel={() => {
            if (!confirming) setPendingPackage(null);
          }}
          onConfirm={() => void confirmPendingPackage()}
        />,
        document.body,
      )}

      {help && helpPlugin && createPortal(
        <aside
          id={`plugin-help-${help.plugin.id}`}
          ref={helpRef}
          className={`plugin-help-window plugin-help-window--${help.placement}`}
          style={{
            left: help.left,
            top: help.top,
            width: help.width,
            maxHeight: help.maxHeight,
          }}
          role="dialog"
          aria-label={`${helpPlugin.name} 说明`}
        >
          <header className="plugin-help-window__head">
            <strong>{helpPlugin.name}</strong>
            <span>{helpPlugin.builtin ? t.plugins.builtin : `v${helpPlugin.version || "0.0.0"}`}</span>
            <button
              type="button"
              className="plugin-help-window__close"
              aria-label="收起说明"
              title="收起说明"
              onClick={() => setHelp(null)}
            >
              ×
            </button>
          </header>
          <p className="plugin-help-window__description">{helpPlugin.description}</p>
          {helpPlugin.actions.length > 0 && (
            <div className="plugin-help-window__actions">
              {helpPlugin.actions.map((action) => (
                <div key={action.id}>
                  <strong>{action.label}</strong>
                  {action.description && <p>{action.description}</p>}
                </div>
              ))}
            </div>
          )}
          <footer className="plugin-help-window__meta">
            {helpPlugin.author && <span>{t.plugins.by} {helpPlugin.author}</span>}
            {helpPlugin.path && <span className="plugin-help-window__path">{helpPlugin.path}</span>}
          </footer>
          <p className="plugin-help-window__security">⚠ {t.plugins.security}</p>
        </aside>,
        document.body,
      )}
    </section>
  );
}
