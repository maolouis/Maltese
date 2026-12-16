// T-46：豆包聊天的常驻权限提示条。
//
// 之前 PetChatView 只看最后一条消息的 `permissionMode`，历史消息一变就会
// 误报/漏报（G4）。这里以 Rust 的当前策略为准，并监听权限变更事件。

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation, type Translations } from "./i18n";
import {
  AGENT_EFFECTIVE_MODE_EVENT,
  AGENT_PERMISSION_EVENT,
  loadAgentPermissionStatus,
  setAgentTier,
  type AgentPermissionStatus,
  type AgentTier,
} from "./agentPermission";
import "./AgentPermissionBanner.css";

type Props = {
  backend: "doubao" | "dsh" | "local";
};

function tierText(t: Translations, tier: AgentTier): string {
  const copy = t.agentPermission;
  if (tier === "strict") return copy.bannerStrict;
  if (tier === "read_only") return copy.bannerReadOnly;
  if (tier === "read_write") return copy.bannerReadWrite;
  return copy.bannerAll;
}

export function AgentPermissionBanner({ backend }: Props) {
  const t = useTranslation();
  const [status, setStatus] = useState<AgentPermissionStatus | null>(null);
  const [effectiveMode, setEffectiveMode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (backend !== "doubao") return;
    let alive = true;
    const load = () => {
      void loadAgentPermissionStatus("doubao")
        .then((next) => {
          if (alive) setStatus(next);
        })
        .catch(() => undefined);
    };
    load();
    const unlisten = import("@tauri-apps/api/event").then(({ listen }) =>
      listen(AGENT_PERMISSION_EVENT, () => load()),
    );
    const unlistenMode = import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ cliId?: string; effectiveMode?: string }>(
        AGENT_EFFECTIVE_MODE_EVENT,
        (event) => {
          if (!alive) return;
          const payload = event.payload;
          if (!payload.cliId || payload.cliId === "doubao") {
            setEffectiveMode(payload.effectiveMode ?? null);
          }
        },
      ),
    );
    return () => {
      alive = false;
      void unlisten.then((off) => off()).catch(() => undefined);
      void unlistenMode.then((off) => off()).catch(() => undefined);
    };
  }, [backend]);

  if (backend !== "doubao" || !status) return null;
  const tier = status.tier;
  const all = status.configuredTier === "all";
  const probeAutoOnly =
    status.probe !== null &&
    status.probe.availableModes.length > 0 &&
    !status.probe.availableModes.some((mode) => mode.toLowerCase() === "default");
  const autoRisk =
    effectiveMode === "auto" ||
    effectiveMode === "auto_only" ||
    status.reason === "auto_only" ||
    probeAutoOnly;
  const className = all
    ? "agent-permission-banner agent-permission-banner--all"
    : tier === "strict"
      ? "agent-permission-banner agent-permission-banner--strict"
      : "agent-permission-banner agent-permission-banner--safe";

  return (
    <div className={className} role={all || autoRisk ? "alert" : "status"}>
      <span className="agent-permission-banner__dot" aria-hidden="true" />
      <div className="agent-permission-banner__copy">
        <strong>{t.agentPermission.bannerTitle}</strong>
        <span>{tierText(t, tier)}</span>
        {all && <span className="agent-permission-banner__restart">{status.needsReconfirmation ? t.agentPermission.needsReconfirmation : t.agentPermission.bannerRestart}</span>}
        {error && <span role="alert">{error}</span>}
        {autoRisk && (
          <span className="agent-permission-banner__restart">
            {t.chat.doubaoAutoPermissionNotice}
          </span>
        )}
      </div>
      {all && <button type="button" className="agent-permission-banner__link" disabled={busy} onClick={() => {
        setBusy(true);
        setError(null);
        void setAgentTier("doubao", "strict").then(setStatus).catch((reason) => setError(String(reason))).finally(() => setBusy(false));
      }}>{t.agentPermission.downgradeStrict}</button>}
      <button
        type="button"
        className="agent-permission-banner__link"
        onClick={() => {
          void invoke("open_settings_window", { source: "agent-permission-banner" }).catch(
            () => undefined,
          );
        }}
      >
        {t.agentPermission.bannerChange}
      </button>
    </div>
  );
}
