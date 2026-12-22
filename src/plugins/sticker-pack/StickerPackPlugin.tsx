// 拓展表情包（T-67 S5）：管理宿主插件 `sticker-pack` 的面板。
//
// 只读展示 `list_pet_sticker_packs` 扫描出的包目录与校验问题；开关写入
// `sticker-pack` 插件命名空间（packOverrides / petRotation / chatStickers / maxPerState），
// 停用/卸载走既有插件中心命令。任何变更都会让桌宠覆盖层立即生效或回退内置表情。
// 设置区留在插件内部，响应卡片「设置」意图：展开 + scrollIntoView + 聚焦首个开关。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "../../i18n";
import { refreshPluginCatalog, usePluginCatalog } from "../../pluginCatalog";
import { petAssetTotalCount } from "../../petCharacters";
import {
  STICKER_PACK_LIMITS,
  STICKER_PACK_PLUGIN_ID,
  packOverrideDisabled,
  withDisabledPlugins,
  type PetStickerPack,
} from "../../petStickerPackTypes";
import { refreshPetStickerPackCatalog, usePetStickerPackCatalog } from "../../petStickerPacks";
import { consumePluginSettingsRequest, usePluginSettingsRequest } from "../pluginSettingsRequest";
import { StickerPackCard } from "./StickerPackCard";
import {
  estimateOverlayPercent,
  formatByteSize,
  issueCounts,
  packEffectiveStatus,
  summarizeStickerPacks,
} from "./stickerPackPanelLogic";
import {
  resetStickerPackSettings,
  setStickerPackOverride,
  setStickerPackSetting,
  useStickerPackSettings,
} from "./stickerPackSettings";
import { toggleStickerPackPlugin, uninstallStickerPackPlugin } from "./stickerPackPluginActions";
import "./StickerPackPlugin.css";

function packDisplayName(pack: PetStickerPack): string {
  return pack.name.trim() || pack.pluginName.trim() || pack.pluginId;
}

export function StickerPackPlugin({ onNotice }: { onNotice?: (notice: string) => void }) {
  const t = useTranslation().stickerPack;
  const catalog = usePetStickerPackCatalog();
  const pluginCatalog = usePluginCatalog();
  const settings = useStickerPackSettings();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocusNonce, setSettingsFocusNonce] = useState(0);
  const [notice, setNotice] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [removeArmed, setRemoveArmed] = useState("");
  const settingsRef = useRef<HTMLElement | null>(null);
  const settingsRequest = usePluginSettingsRequest(STICKER_PACK_PLUGIN_ID);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    onNotice?.(message);
  }, [onNotice]);

  // 面板挂载时立即重扫一次（桌宠侧仍用空闲时拉取的同一份只读目录）。
  useEffect(() => {
    void refreshPetStickerPackCatalog();
    void refreshPluginCatalog();
  }, []);

  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsOpen(true);
    setSettingsFocusNonce(settingsRequest.nonce);
    consumePluginSettingsRequest(STICKER_PACK_PLUGIN_ID, settingsRequest.nonce);
  }, [settingsRequest]);

  useEffect(() => {
    if (!settingsOpen || settingsFocusNonce === 0) return;
    const node = settingsRef.current;
    if (!node) return;
    node.scrollIntoView({ block: "nearest" });
    node.querySelector<HTMLElement>("button[role='switch']")?.focus();
  }, [settingsOpen, settingsFocusNonce]);

  // 叠加插件中心停用状态镜像：停用包立即从生效视图移除（R7 回退内置）。
  const effectiveCatalog = useMemo(
    () => withDisabledPlugins(catalog, pluginCatalog.disabledIds),
    [catalog, pluginCatalog.disabledIds],
  );
  const stats = useMemo(
    () => summarizeStickerPacks(effectiveCatalog, settings),
    [effectiveCatalog, settings],
  );
  const pluginById = useMemo(
    () => new Map(pluginCatalog.plugins.map((plugin) => [plugin.id, plugin])),
    [pluginCatalog.plugins],
  );
  const catalogIssues = effectiveCatalog.issues;
  const catalogIssueCounts = useMemo(() => issueCounts(catalogIssues), [catalogIssues]);
  const builtinCount = petAssetTotalCount();
  const packs = effectiveCatalog.packs;

  const toggleSettings = () => {
    setSettingsOpen((open) => !open);
    setSettingsFocusNonce((nonce) => nonce + 1);
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([refreshPetStickerPackCatalog(), refreshPluginCatalog()]);
      showNotice(t.refreshed);
    } catch {
      showNotice(t.refreshFailed);
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenPluginsDir = async () => {
    try {
      await invoke("open_plugins_directory");
    } catch (error) {
      showNotice(`${t.openPluginsDirFailed}：${String(error)}`);
    }
  };

  const handleResetSettings = () => {
    resetStickerPackSettings();
    showNotice(t.defaultsRestored);
  };

  const handleToggleOverride = (pack: PetStickerPack, enabled: boolean) => {
    setRemoveArmed("");
    setStickerPackOverride(pack.pluginId, enabled);
    // 设置写入同窗口 store 后，桌宠/陪伴狗/跟随狗订阅的 overlay 立即重算；无需刷新目录。
    showNotice(enabled ? t.packResumed(packDisplayName(pack)) : t.packPaused(packDisplayName(pack)));
  };

  const handleTogglePlugin = async (pack: PetStickerPack) => {
    if (busyPluginId) return;
    const name = packDisplayName(pack);
    const currentlyDisabled =
      pluginCatalog.disabledIds.includes(pack.pluginId) || pack.disabled;
    setRemoveArmed("");
    setBusyPluginId(pack.pluginId);
    try {
      const result = await toggleStickerPackPlugin(
        pack.pluginId,
        currentlyDisabled,
        pluginCatalog.fallbackProfile,
      );
      if (!result.ok) {
        showNotice(t.pluginToggleFailed(
          result.rollbackError ? `${result.error}；${result.rollbackError}` : result.error,
        ));
        return;
      }
      if (result.warning) {
        showNotice(t.pluginToggleWarning(result.warning));
        return;
      }
      showNotice(result.enabled ? t.pluginEnabled(name) : t.pluginDisabled(name));
    } finally {
      setBusyPluginId(null);
    }
  };

  const handleRemove = async (pack: PetStickerPack) => {
    if (busyPluginId) return;
    const id = pack.pluginId;
    const name = packDisplayName(pack);
    if (removeArmed !== id) {
      setRemoveArmed(id);
      showNotice(t.uninstallConfirmNotice(name));
      return;
    }
    setRemoveArmed("");
    setBusyPluginId(id);
    try {
      const result = await uninstallStickerPackPlugin(id);
      if (!result.ok) {
        showNotice(t.uninstallFailed(result.error));
        return;
      }
      if (result.warning) {
        showNotice(t.uninstallWarning(name, result.warning));
        return;
      }
      showNotice(t.uninstallDone(name));
    } finally {
      setBusyPluginId(null);
    }
  };

  return (
    <div className="sticker-pack-page">
      <header className="sp-header">
        <div className="sp-heading">
          <span className="sp-kicker">{t.kicker}</span>
          <h2>{t.title}</h2>
          <p>{t.subtitle}</p>
        </div>
        <div className="sp-header__actions">
          <button
            type="button"
            className={`sp-btn${settingsOpen ? " sp-btn--primary" : ""}`}
            aria-expanded={settingsOpen}
            aria-controls="sticker-pack-settings"
            aria-label={settingsOpen ? t.closeSettings : t.settings}
            onClick={toggleSettings}
          >
            {settingsOpen ? t.closeSettings : t.settings}
          </button>
          <button
            type="button"
            className="sp-btn"
            disabled={refreshing}
            onClick={() => { void handleRefresh(); }}
          >
            {refreshing ? t.refreshing : t.refresh}
          </button>
        </div>
      </header>

      {notice && (
        <p className="sp-notice" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      {effectiveCatalog.managerDisabled && (
        <p className="sp-banner sp-banner--warn" role="alert">
          {t.managerDisabled}
        </p>
      )}

      <section className="sp-overview" aria-label={t.overviewLabel}>
        <div className="sp-stat">
          <span>{t.overviewPacks}</span>
          <strong>{stats.installedPacks}</strong>
        </div>
        <div className="sp-stat">
          <span>{t.overviewActive}</span>
          <strong>{stats.activePacks}</strong>
        </div>
        <div className="sp-stat">
          <span>{t.overviewFrames}</span>
          <strong>{stats.activeEntries}</strong>
        </div>
        <div className="sp-stat">
          <span>{t.overviewSize}</span>
          <strong>{formatByteSize(stats.totalBytes)}</strong>
        </div>
        <p className="sp-overview__note">{t.builtinNote(builtinCount)}</p>
      </section>

      {settingsOpen && (
        <section
          id="sticker-pack-settings"
          ref={settingsRef}
          className="sp-settings"
          data-plugin-settings="sticker-pack"
          aria-label={t.settingsTitle}
        >
          <div className="sp-settings__head">
            <div>
              <h3>{t.settingsTitle}</h3>
              <p>{t.settingsHint}</p>
            </div>
            <span className="sp-chip sp-chip--info">sticker-pack</span>
          </div>

          <div className="sp-setting-row">
            <div className="sp-setting-row__copy">
              <strong>{t.petRotation}</strong>
              <p>{t.petRotationHint}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.petRotation}
              aria-label={t.petRotation}
              className={`sp-switch${settings.petRotation ? " is-on" : ""}`}
              onClick={() => setStickerPackSetting("petRotation", !settings.petRotation)}
            >
              <span className="sp-switch__knob" />
            </button>
          </div>

          <div className="sp-setting-row">
            <div className="sp-setting-row__copy">
              <strong>
                {t.chatStickers}
                <span className="sp-chip sp-chip--warn sp-chip--inline">{t.chatStickersBadge}</span>
              </strong>
              <p>{t.chatStickersHint}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.chatStickers}
              aria-label={t.chatStickers}
              className={`sp-switch${settings.chatStickers ? " is-on" : ""}`}
              onClick={() => setStickerPackSetting("chatStickers", !settings.chatStickers)}
            >
              <span className="sp-switch__knob" />
            </button>
          </div>

          <div className="sp-setting-row sp-setting-row--column">
            <div className="sp-setting-row__copy">
              <label htmlFor="sticker-pack-max-per-state">{t.maxPerState}</label>
              <p>{t.maxPerStateHint}</p>
            </div>
            <div className="sp-range">
              <input
                id="sticker-pack-max-per-state"
                type="range"
                min={0}
                max={STICKER_PACK_LIMITS.maxPerStateLimit}
                step={1}
                value={settings.maxPerState}
                aria-label={t.maxPerState}
                aria-valuetext={t.maxPerStateValue(settings.maxPerState)}
                onChange={(event) => setStickerPackSetting("maxPerState", Number(event.target.value))}
              />
              <output htmlFor="sticker-pack-max-per-state">
                {t.maxPerStateValue(settings.maxPerState)}
              </output>
            </div>
            <p className="sp-range__estimate">
              {t.maxPerStateEstimate(estimateOverlayPercent(settings.maxPerState))}
            </p>
          </div>

          <div className="sp-settings__foot">
            <button type="button" className="sp-btn sp-btn--small" onClick={handleResetSettings}>
              {t.resetDefaults}
            </button>
          </div>
        </section>
      )}

      {catalogIssues.length > 0 && (
        <section className="sp-validation" aria-label={t.validationTitle}>
          <div className="sp-section-head">
            <h3>{t.validationTitle}</h3>
            <span className="sp-section-head__meta">
              {catalogIssueCounts.errors > 0 && t.validationErrors(catalogIssueCounts.errors)}
              {catalogIssueCounts.errors > 0 && catalogIssueCounts.warnings > 0 && " · "}
              {catalogIssueCounts.warnings > 0 && t.validationWarnings(catalogIssueCounts.warnings)}
            </span>
          </div>
          <ul className="sp-issues-list">
            {catalogIssues.map((issue, index) => (
              <li
                key={`${issue.pluginId}:${issue.code}:${issue.entry ?? ""}:${index}`}
                className={`sp-issue sp-issue--${issue.severity === "error" ? "error" : "warning"}`}
              >
                <span className="sp-issue__severity">
                  {issue.severity === "error" ? t.severityError : t.severityWarning}
                </span>
                <code>{issue.code}</code>
                {issue.pluginId && <span className="sp-issue__plugin">{issue.pluginId}</span>}
                <span className="sp-issue__message">{issue.message}</span>
                {issue.entry && <span className="sp-issue__entry">{t.issueEntry(issue.entry)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="sp-packs" aria-label={t.packsTitle(stats.installedPacks)}>
        <div className="sp-section-head">
          <h3>{t.packsTitle(stats.installedPacks)}</h3>
          {stats.activeEntries > 0 && (
            <span className="sp-section-head__meta">{t.overviewFrames} · {stats.activeEntries}</span>
          )}
        </div>
        {packs.length === 0 ? (
          <div className="sp-empty">
            <strong>{t.emptyTitle}</strong>
            <p>{t.emptyHint}</p>
            <div className="sp-empty__actions">
              <button type="button" className="sp-btn" onClick={() => { void handleOpenPluginsDir(); }}>
                {t.openPluginsDir}
              </button>
              <button
                type="button"
                className="sp-btn"
                disabled={refreshing}
                onClick={() => { void handleRefresh(); }}
              >
                {refreshing ? t.refreshing : t.refresh}
              </button>
            </div>
          </div>
        ) : (
          <div className="sp-list">
            {packs.map((pack) => {
              const status = packEffectiveStatus(
                pack,
                settings,
                effectiveCatalog.managerDisabled,
              );
              return (
                <StickerPackCard
                  key={pack.pluginId}
                  pack={pack}
                  status={status}
                  plugin={pluginById.get(pack.pluginId)}
                  overrideOn={!packOverrideDisabled(settings, pack.pluginId)}
                  isManagerPlugin={pack.pluginId === STICKER_PACK_PLUGIN_ID}
                  copy={t}
                  busy={busyPluginId === pack.pluginId}
                  removeArmed={removeArmed === pack.pluginId}
                  onToggleOverride={(enabled) => handleToggleOverride(pack, enabled)}
                  onTogglePlugin={() => { void handleTogglePlugin(pack); }}
                  onRemove={() => { void handleRemove(pack); }}
                />
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}