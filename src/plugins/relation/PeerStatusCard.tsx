// 对方状态卡：只展示 character/action/vitals/online/status_text，不展示聊天正文。
import type { NetworkAction, PeerPresence } from "./api";
import { PET_CHARACTER_LABELS, type PetCharacterId } from "../../petCharacters";
import { petAvatarUrl } from "../../petAvatars";
import type { TransportState } from "./rtc";

const ACTION_LABELS: Record<NetworkAction, string> = {
  idle: "待机",
  attention: "在关注",
  working: "工作中",
  affectionate: "撒娇",
  eating: "吃饭",
  sleeping: "睡觉",
  celebrate: "庆祝",
  playing: "玩耍",
  held: "被抱起",
  shy: "害羞",
  relax: "放松",
  upset: "不开心",
};

const TRANSPORT_LABELS: Record<TransportState, string> = {
  idle: "未连接",
  signaling: "连接中",
  connecting: "连接中",
  p2p: "直连",
  relay: "中转",
  reconnecting: "重连中",
  offline: "离线",
};

function characterFor(peer: PeerPresence): PetCharacterId {
  return peer.character_id === "xiaojimao" || peer.character_id === "duo"
    ? peer.character_id
    : "xiaobai";
}

function timeLabel(updatedAt: number): string {
  if (!updatedAt) return "";
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - updatedAt));
  if (seconds < 60) return "刚刚更新";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`;
  return `${Math.floor(seconds / 3600)} 小时前更新`;
}

interface PeerStatusCardProps {
  peer: PeerPresence | null;
  transport: TransportState;
  relayOnly: boolean;
  onToggleRelayOnly: (value: boolean) => void;
  onRefresh: () => void;
}

function VitalBar({ label, value }: { label: string; value: number }) {
  return (
    <span className="relation-vital" title={`${label} ${value}/5`}>
      <span>{label}</span>
      <span className="relation-vital__track" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => (
          <i key={index} className={index < value ? "is-on" : ""} />
        ))}
      </span>
    </span>
  );
}

export function PeerStatusCard({
  peer,
  transport,
  relayOnly,
  onToggleRelayOnly,
  onRefresh,
}: PeerStatusCardProps) {
  const transportLabel = TRANSPORT_LABELS[transport];
  return (
    <div className="relation-status-card" aria-label="对方状态">
      <div className="relation-status-card__head">
        <div className="relation-status-card__identity">
          {peer ? (
            <img
              className="relation-status-card__avatar"
              src={petAvatarUrl(characterFor(peer))}
              alt=""
              width={56}
              height={56}
            />
          ) : (
            <span className="relation-status-card__avatar relation-status-card__avatar--empty" aria-hidden="true" />
          )}
          <div>
            <strong>{peer?.display_name ?? "等待对方"}</strong>
            <span className="relation-status-card__sub">
              {peer ? PET_CHARACTER_LABELS[characterFor(peer)] : "对方还没有同步状态"}
            </span>
          </div>
        </div>
        <div className="relation-status-card__transport">
          <span className={`relation-transport relation-transport--${transport}`}>
            <i aria-hidden="true" />
            {transportLabel}
          </span>
          <button type="button" className="relation-status-card__refresh" onClick={onRefresh}>
            刷新
          </button>
        </div>
      </div>

      {peer ? (
        <>
          <div className="relation-status-card__line">
            <span className={peer.online ? "relation-online" : "relation-online is-offline"}>
              {peer.online ? "在线" : "离线"}
            </span>
            <strong>{ACTION_LABELS[peer.action]}</strong>
            {peer.status_text && <span className="relation-status-card__text">{peer.status_text}</span>}
          </div>
          <div className="relation-status-card__vitals">
            <VitalBar label="体力" value={peer.vitals.energy} />
            <VitalBar label="情绪" value={peer.vitals.mood} />
            <VitalBar label="亲密" value={peer.vitals.bond} />
            <VitalBar label="专注" value={peer.vitals.focus} />
          </div>
          <span className="relation-status-card__updated">{timeLabel(peer.updated_at)}</span>
        </>
      ) : (
        <p className="relation-status-card__waiting">打开对方的关系面板并保持在线，状态会在 60 秒内出现。</p>
      )}

      <label className="relation-status-card__relay">
        <input
          type="checkbox"
          checked={relayOnly}
          onChange={(event) => onToggleRelayOnly(event.currentTarget.checked)}
        />
        仅中转（不启用 P2P 直连）
      </label>
    </div>
  );
}
