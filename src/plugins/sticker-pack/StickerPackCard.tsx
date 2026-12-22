// 拓展表情包（T-67 S5）：单个已安装表情包卡片。
//
// 展示来源（author / license / source）、适用角色、每状态帧数、校验问题与懒加载预览；
// 卡片上的开关对应设置命名空间里的 `packOverrides`，停用/卸载走既有插件命令，
// 变更后桌宠覆盖层立即回退内置表情。
import { useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { PluginInfo } from "../../pluginCatalog";
import type { Translations } from "../../i18n/types";
import type { PetStickerPack, PetStickerPackEntry } from "../../petStickerPackTypes";
import {
  STICKER_PACK_PREVIEW_INITIAL,
  computePackStats,
  formatByteSize,
  issueCounts,
  topStateCounts,
  type StickerPackEffectiveStatus,
} from "./stickerPackPanelLogic";

type StickerPackCopy = Translations["stickerPack"];

export type StickerPackCardProps = {
  pack: PetStickerPack;
  status: StickerPackEffectiveStatus;
  plugin?: PluginInfo;
  overrideOn: boolean;
  isManagerPlugin: boolean;
  copy: StickerPackCopy;
  busy: boolean;
  removeArmed: boolean;
  onToggleOverride: (enabled: boolean) => void;
  onTogglePlugin: () => void;
  onRemove: () => void;
};

function statusLabel(status: StickerPackEffectiveStatus, copy: StickerPackCopy): string {
  switch (status) {
    case "active":
      return copy.statusActive;
    case "manager-disabled":
      return copy.statusManagerDisabled;
    case "plugin-disabled":
      return copy.statusPluginDisabled;
    case "paused-override":
      return copy.statusPausedOverride;
    case "paused-settings":
      return copy.statusPausedSettings;
    default:
      return copy.statusEmpty;
  }
}

function statusTone(status: StickerPackEffectiveStatus): "ok" | "error" | "muted" {
  if (status === "active") return "ok";
  if (status === "empty") return "error";
  return "muted";
}

function characterLabel(id: string, copy: StickerPackCopy): string {
  if (id === "xiaobai") return copy.characterXiaobai;
  if (id === "xiaojimao") return copy.characterXiaojimao;
  if (id === "duo") return copy.characterDuo;
  return id;
}

function previewSrcFor(file: string): string {
  try {
    return convertFileSrc(file);
  } catch {
    return "";
  }
}

function StickerPackPreviewTile({
  entry,
  copy,
}: {
  entry: PetStickerPackEntry;
  copy: StickerPackCopy;
}) {
  const [failed, setFailed] = useState(false);
  const [src] = useState(() => previewSrcFor(entry.file));
  const caption = entry.label.trim() || entry.relativeFile.split(/[\\/]/).pop() || entry.relativeFile;
  const targets = [
    ...entry.states,
    ...entry.actions.map((action) => `@${action}`),
    ...entry.emotions.map((emotion) => `~${emotion}`),
  ].join(" · ");
  const title = [
    caption,
    targets,
    `${entry.width}×${entry.height}`,
    formatByteSize(entry.bytes),
  ].filter(Boolean).join(" · ");
  return (
    <figure className="sp-tile" title={title}>
      {!failed && src ? (
        <img
          src={src}
          alt={copy.previewAlt(caption)}
          loading="lazy"
          decoding="async"
          width={72}
          height={72}
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="sp-tile__fallback" role="img" aria-label={copy.previewFailed}>
          {copy.previewFailed}
        </div>
      )}
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

export function StickerPackCard({
  pack,
  status,
  plugin,
  overrideOn,
  isManagerPlugin,
  copy,
  busy,
  removeArmed,
  onToggleOverride,
  onTogglePlugin,
  onRemove,
}: StickerPackCardProps) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLimit, setPreviewLimit] = useState(STICKER_PACK_PREVIEW_INITIAL);
  const stats = useMemo(() => computePackStats(pack), [pack]);
  const counts = issueCounts(pack.issues);
  const displayName = pack.name.trim() || pack.pluginName.trim() || pack.pluginId;
  const pluginDisabled = status === "plugin-disabled" || pack.disabled;
  const topStates = topStateCounts(stats.stateCounts, 4);
  const visibleEntries = previewOpen ? pack.entries.slice(0, previewLimit) : [];
  const hiddenCount = Math.max(0, pack.entries.length - visibleEntries.length);
  const author = plugin?.author?.trim() || copy.metaMissing;
  const license = pack.license.trim() || copy.metaMissing;
  const source = pack.source.trim() || copy.metaMissing;
  const characters = pack.characters.length > 0
    ? pack.characters.map((id) => characterLabel(id, copy)).join(" / ")
    : copy.metaMissing;

  const togglePreview = () => {
    setPreviewOpen((open) => !open);
    setPreviewLimit(STICKER_PACK_PREVIEW_INITIAL);
  };

  return (
    <article className="sp-card" data-sticker-pack-id={pack.pluginId} aria-label={displayName}>
      <header className="sp-card__head">
        <div className="sp-card__title">
          <div className="sp-card__name-row">
            <h4>{displayName}</h4>
            <span className={`sp-badge sp-badge--${statusTone(status)}`}>{statusLabel(status, copy)}</span>
          </div>
          <p className="sp-card__meta">
            {pack.pluginId} · v{pack.pluginVersion.trim() || "—"}
          </p>
        </div>
        <div className="sp-card__actions">
          <div className="sp-card__override">
            <span>{copy.overrideLabel}</span>
            <button
              type="button"
              role="switch"
              aria-checked={overrideOn}
              aria-label={copy.overrideAria(displayName)}
              className={`sp-switch${overrideOn ? " is-on" : ""}`}
              onClick={() => onToggleOverride(!overrideOn)}
            >
              <span className="sp-switch__knob" />
            </button>
          </div>
          {!isManagerPlugin && (
            <>
              <button
                type="button"
                className="sp-btn sp-btn--small"
                disabled={busy}
                onClick={onTogglePlugin}
              >
                {pluginDisabled ? copy.enablePlugin : copy.disablePlugin}
              </button>
              <button
                type="button"
                className={`sp-btn sp-btn--small ${removeArmed ? "sp-btn--danger" : "sp-btn--ghost-danger"}`}
                disabled={busy}
                onClick={onRemove}
              >
                {removeArmed ? copy.uninstallConfirm : copy.uninstall}
              </button>
            </>
          )}
          {isManagerPlugin && <span className="sp-card__self-hint">{copy.managerSelfHint}</span>}
        </div>
      </header>

      <dl className="sp-card__facts">
        <div>
          <dt>{copy.metaAuthor}</dt>
          <dd>{author}</dd>
        </div>
        <div>
          <dt>{copy.metaLicense}</dt>
          <dd>{license}</dd>
        </div>
        <div>
          <dt>{copy.metaSource}</dt>
          <dd title={source}>{source}</dd>
        </div>
        <div>
          <dt>{copy.metaCharacters}</dt>
          <dd>{characters}</dd>
        </div>
      </dl>

      <div className="sp-card__stats">
        <span className="sp-chip">{copy.entriesCount(stats.entries)}</span>
        <span className="sp-chip">{formatByteSize(stats.totalBytes)}</span>
        {counts.errors === 0 && counts.warnings === 0 ? (
          <span className="sp-chip sp-chip--ok">{copy.validationClean}</span>
        ) : (
          <>
            {counts.errors > 0 && (
              <span className="sp-chip sp-chip--error">{copy.validationErrors(counts.errors)}</span>
            )}
            {counts.warnings > 0 && (
              <span className="sp-chip sp-chip--warn">{copy.validationWarnings(counts.warnings)}</span>
            )}
          </>
        )}
        {stats.stickerTaggedEntries > 0 && (
          <span className="sp-chip sp-chip--info">{copy.chatTagged(stats.stickerTaggedEntries)}</span>
        )}
      </div>

      {stats.entries === 0 ? (
        <p className="sp-card__empty">{copy.noEntries}</p>
      ) : (
        <div className="sp-states">
          <span className="sp-states__label">{copy.statesLabel}</span>
          <div className="sp-states__chips" title={stats.stateCounts.map(({ state, count }) => `${state} ×${count}`).join(" · ")}>
            {topStates.visible.map(({ state, count }) => (
              <span key={state} className="sp-state-chip">{state} ×{count}</span>
            ))}
            {topStates.remaining > 0 && (
              <span className="sp-state-chip sp-state-chip--more">{copy.statesMore(topStates.remaining)}</span>
            )}
          </div>
        </div>
      )}

      {pack.issues.length > 0 && (
        <ul className="sp-card__issues">
          {pack.issues.map((issue, index) => (
            <li
              key={`${issue.code}:${issue.entry ?? ""}:${index}`}
              className={`sp-issue sp-issue--${issue.severity === "error" ? "error" : "warning"}`}
            >
              <span className="sp-issue__severity">
                {issue.severity === "error" ? copy.severityError : copy.severityWarning}
              </span>
              <code>{issue.code}</code>
              <span className="sp-issue__message">{issue.message}</span>
              {issue.entry && <span className="sp-issue__entry">{copy.issueEntry(issue.entry)}</span>}
            </li>
          ))}
        </ul>
      )}

      {stats.entries > 0 && (
        <div className="sp-preview">
          <div className="sp-preview__bar">
            <button
              type="button"
              className="sp-btn sp-btn--small"
              aria-expanded={previewOpen}
              onClick={togglePreview}
            >
              {previewOpen ? copy.previewHide : copy.previewShow(stats.entries)}
            </button>
            {previewOpen && previewLimit > STICKER_PACK_PREVIEW_INITIAL && (
              <button
                type="button"
                className="sp-btn sp-btn--small sp-btn--link"
                onClick={() => setPreviewLimit(STICKER_PACK_PREVIEW_INITIAL)}
              >
                {copy.previewLess}
              </button>
            )}
          </div>
          {previewOpen && (
            <>
              <div className="sp-preview__grid">
                {visibleEntries.map((entry) => (
                  <StickerPackPreviewTile key={entry.id} entry={entry} copy={copy} />
                ))}
              </div>
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="sp-btn sp-btn--small sp-preview__more"
                  onClick={() => setPreviewLimit((limit) => Math.min(pack.entries.length, limit + STICKER_PACK_PREVIEW_INITIAL))}
                >
                  {copy.previewMore(hiddenCount)}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </article>
  );
}