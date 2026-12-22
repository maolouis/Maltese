import { useTranslation } from "../i18n";
import type { PluginPackagePreview } from "../pluginCatalog";

export type PluginInstallDialogProps = {
  preview: PluginPackagePreview;
  consentChecked: boolean;
  allowDowngradeChecked: boolean;
  busy: boolean;
  onConsentChange: (checked: boolean) => void;
  onAllowDowngradeChange: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
};

function safeHomepage(homepage: string): string | null {
  const trimmed = homepage.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

/**
 * 安装 / 升级能力确认弹窗（T-49 S5）。
 *
 * 安装前列出能力、信任级别、来源与版本；升级时额外列出权限/动作差异，
 * 新增权限或动作命令变化必须显式勾选确认，降级需要单独勾选确认。
 */
export function PluginInstallDialog({
  preview,
  consentChecked,
  allowDowngradeChecked,
  busy,
  onConsentChange,
  onAllowDowngradeChange,
  onCancel,
  onConfirm,
}: PluginInstallDialogProps) {
  const t = useTranslation();
  const isUpgradeFlow = preview.existingInstalled;
  const nextAction = preview.nextAction;
  const blocked = isUpgradeFlow && nextAction === "blocked";
  const isDowngrade = isUpgradeFlow && nextAction === "downgrade";
  const isRepair = isUpgradeFlow && nextAction === "repair";
  const needsConsent = isUpgradeFlow && preview.requiresConsent;
  const confirmDisabled =
    busy || blocked || (needsConsent && !consentChecked) || (isDowngrade && !allowDowngradeChecked);

  const title = !isUpgradeFlow
    ? t.plugins.confirmInstallTitle
    : isDowngrade
      ? t.plugins.confirmDowngradeTitle
      : isRepair
        ? t.plugins.confirmRepairTitle
        : t.plugins.confirmUpgradeTitle;
  const confirmLabel = !isUpgradeFlow
    ? t.plugins.confirmInstall
    : isDowngrade
      ? t.plugins.confirmDowngrade
      : isRepair
        ? t.plugins.confirmRepair
        : t.plugins.confirmUpgrade;

  const capabilityLabel = (capability: string) => {
    if (capability === "process") return t.plugins.capabilityProcess;
    if (capability === "ui.html") return t.plugins.capabilityUiHtml;
    return capability;
  };
  const actionLabel = (actionId: string) =>
    preview.actions.find((action) => action.id === actionId)?.label ?? actionId;
  const diff = preview.permissionDiff;
  const hasPermissionChanges =
    diff.addedCapabilities.length > 0 ||
    diff.removedCapabilities.length > 0 ||
    diff.actionsAdded.length > 0 ||
    diff.actionsChanged.length > 0 ||
    diff.uiChanged;
  const homepage = safeHomepage(preview.homepage);

  return (
    <div
      className="plugin-install-dialog__backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <section
        className="plugin-install-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="plugin-install-dialog__head">
          <div>
            <h3>{title}</h3>
            <p className="plugin-install-dialog__identity">
              <strong>{preview.name}</strong>
              <span>{preview.id}</span>
              <span>
                {isUpgradeFlow && preview.existingVersion
                  ? t.plugins.dialogVersionArrow(`v${preview.existingVersion}`, `v${preview.version}`)
                  : `v${preview.version}`}
              </span>
            </p>
          </div>
          <button
            type="button"
            className="plugin-install-dialog__close"
            aria-label={t.plugins.cancel}
            disabled={busy}
            onClick={onCancel}
          >
            ×
          </button>
        </header>

        <p className="plugin-install-dialog__description">{preview.description}</p>

        <dl className="plugin-install-dialog__meta">
          <div>
            <dt>{t.plugins.dialogTrust}</dt>
            <dd>
              {preview.trust === "preset"
                ? t.plugins.dialogTrustPreset
                : preview.trust === "official"
                  ? t.plugins.dialogTrustOfficial
                  : t.plugins.dialogTrustLocal}
            </dd>
          </div>
          <div>
            <dt>{t.plugins.dialogSource}</dt>
            <dd>
              {preview.sourceKind === "zip" ? t.plugins.dialogSourceZip : t.plugins.dialogSourceFolder}
            </dd>
          </div>
          <div>
            <dt>{t.plugins.dialogSchema}</dt>
            <dd>
              {preview.schemaVersion >= 2 ? t.plugins.dialogSchemaV2 : t.plugins.dialogSchemaV1}
            </dd>
          </div>
          {preview.author && (
            <div>
              <dt>{t.plugins.dialogAuthor}</dt>
              <dd>{preview.author}</dd>
            </div>
          )}
          {preview.license && (
            <div>
              <dt>{t.plugins.dialogLicense}</dt>
              <dd>{preview.license}</dd>
            </div>
          )}
          {homepage && (
            <div>
              <dt>{t.plugins.dialogHomepage}</dt>
              <dd className="plugin-install-dialog__homepage">{homepage}</dd>
            </div>
          )}
        </dl>

        <div className="plugin-install-dialog__section">
          <h4>{t.plugins.dialogCapabilities}</h4>
          {preview.capabilities.length === 0 ? (
            <p className="plugin-install-dialog__muted">{t.plugins.dialogNoCapabilities}</p>
          ) : (
            <ul className="plugin-install-dialog__chips">
              {preview.capabilities.map((capability) => (
                <li key={capability} className="plugin-install-dialog__chip">
                  {capabilityLabel(capability)}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="plugin-install-dialog__section">
          <h4>{t.plugins.dialogActions}</h4>
          {preview.actions.length === 0 ? (
            <p className="plugin-install-dialog__muted">{t.plugins.dialogNoActions}</p>
          ) : (
            <ul className="plugin-install-dialog__actions">
              {preview.actions.map((action) => (
                <li key={action.id}>
                  <strong>{action.label}</strong>
                  {action.description && <span>{action.description}</span>}
                  <code>{[action.command, ...action.args].join(" ")}</code>
                </li>
              ))}
            </ul>
          )}
        </div>

        {isUpgradeFlow && hasPermissionChanges && (
          <div className="plugin-install-dialog__section plugin-install-dialog__section--diff">
            <h4>{t.plugins.dialogPermissionChanges}</h4>
            <ul className="plugin-install-dialog__diff">
              {diff.addedCapabilities.map((capability) => (
                <li key={`cap-${capability}`} className="plugin-install-dialog__diff--added">
                  + {t.plugins.dialogAddedCapability}：{capabilityLabel(capability)}
                </li>
              ))}
              {diff.removedCapabilities.map((capability) => (
                <li key={`cap-out-${capability}`} className="plugin-install-dialog__diff--removed">
                  - {t.plugins.dialogRemovedCapability}：{capabilityLabel(capability)}
                </li>
              ))}
              {diff.actionsAdded.map((actionId) => (
                <li key={`act-add-${actionId}`} className="plugin-install-dialog__diff--added">
                  + {t.plugins.dialogAddedAction}：{actionLabel(actionId)}
                </li>
              ))}
              {diff.actionsChanged.map((actionId) => (
                <li key={`act-chg-${actionId}`} className="plugin-install-dialog__diff--changed">
                  ~ {t.plugins.dialogChangedAction}：{actionLabel(actionId)}
                </li>
              ))}
              {diff.uiChanged && <li>{t.plugins.dialogUiChanged}</li>}
            </ul>
          </div>
        )}

        {isRepair && (
          <p className="plugin-install-dialog__note">{t.plugins.dialogRepairNote}</p>
        )}
        {blocked && (
          <p className="plugin-install-dialog__note plugin-install-dialog__note--danger">
            {t.plugins.dialogBlocked}
          </p>
        )}
        {needsConsent && !blocked && (
          <label className="plugin-install-dialog__consent">
            <input
              type="checkbox"
              checked={consentChecked}
              disabled={busy}
              onChange={(event) => onConsentChange(event.currentTarget.checked)}
            />
            <span>{t.plugins.consentNewPermissions}</span>
          </label>
        )}
        {isDowngrade && !blocked && (
          <label className="plugin-install-dialog__consent">
            <input
              type="checkbox"
              checked={allowDowngradeChecked}
              disabled={busy}
              onChange={(event) => onAllowDowngradeChange(event.currentTarget.checked)}
            />
            <span>{t.plugins.consentDowngrade}</span>
          </label>
        )}

        <p className="plugin-install-dialog__warning">⚠ {t.plugins.dialogSecurityWarning}</p>

        <footer className="plugin-install-dialog__footer">
          <button type="button" disabled={busy} onClick={onCancel}>
            {t.plugins.cancel}
          </button>
          {!blocked && (
            <button
              type="button"
              className="plugin-install-dialog__primary"
              disabled={confirmDisabled}
              onClick={onConfirm}
            >
              {busy ? t.plugins.dialogWorking : confirmLabel}
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}