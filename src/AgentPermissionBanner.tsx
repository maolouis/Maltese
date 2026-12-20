// T-46：豆包聊天的常驻权限提示条。
//
// 之前 PetChatView 只看最后一条消息的 `permissionMode`，历史消息一变就会
// 误报/漏报（G4）。这里以 Rust 的当前策略为准，并监听权限变更事件。
// T-54 QA：显示判定统一走 agentPermissionBannerModel 的纯函数，便于 Node 单测。

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "./i18n";
import {
  AGENT_EFFECTIVE_MODE_EVENT,
  AGENT_PERMISSION_EVENT,
  loadAgentPermissionStatus,
  setAgentTier,
  type AgentPermissionStatus,
} from "./agentPermission";
import {
  BANNER_CLI_ID,
  RECONFIRM_SOURCE,
  bannerView,
  runDowngradeToStrict,
} from "./agentPermissionBannerModel";
import "./AgentPermissionBanner.css";

type Props = {
  backend: "doubao" | "dsh" | "local";
};

function openSettings(source: string) {
  void invoke("open_settings_window", { source }).catch(() => undefined);
}

export function AgentPermissionBanner({ backend }: Props) {
  const t = useTranslation();
  const [status, setStatus] = useState<AgentPermissionStatus | null>(null);
  const [effectiveMode, setEffectiveMode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (backend !== BANNER_CLI_ID) return;
    let alive = true;
    const load = () => {
      void loadAgentPermissionStatus(BANNER_CLI_ID)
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
          if (!payload.cliId || payload.cliId === BANNER_CLI_ID) {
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

  const view = bannerView(backend, status, effectiveMode);
  if (!view.visible) return null;

  return (
    <div className={view.className} role={view.role}>
      <span className="agent-permission-banner__dot" aria-hidden="true" />
      <div className="agent-permission-banner__copy">
        <strong>{t.agentPermission.bannerTitle}</strong>
        <span>{t.agentPermission[view.tierKey]}</span>
        {view.reconfirmationKey && (
          <span className="agent-permission-banner__restart">
            {t.agentPermission[view.reconfirmationKey]}
          </span>
        )}
        {error && <span role="alert">{error}</span>}
        {view.autoRisk && (
          <span className="agent-permission-banner__restart">
            {t.chat.doubaoAutoPermissionNotice}
          </span>
        )}
      </div>
      {view.showDowngrade && (
        <button
          type="button"
          className="agent-permission-banner__link"
          disabled={busy}
          onClick={() => {
            void runDowngradeToStrict({
              setTier: setAgentTier,
              setStatus,
              setBusy,
              setError,
            });
          }}
        >
          {t.agentPermission.downgradeStrict}
        </button>
      )}
      {view.showReconfirm && (
        <button
          type="button"
          className="agent-permission-banner__link"
          onClick={() => openSettings(RECONFIRM_SOURCE)}
        >
          {t.agentPermission.reconfirmAll}
        </button>
      )}
      <button
        type="button"
        className="agent-permission-banner__link"
        onClick={() => openSettings("agent-permission-banner")}
      >
        {t.agentPermission.bannerChange}
      </button>
    </div>
  );
}
