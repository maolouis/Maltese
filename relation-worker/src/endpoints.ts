import type { PetCharacter, PetPresence } from "./presence.ts";
import type { RtcSignalEnvelope } from "./signals.ts";
/* ------------------------------------------------------------------ */
/* 冻结的 v1 接口面（M0 只实现 GET /health，其余按 stage 返回 501）      */
/* ------------------------------------------------------------------ */

export type ContractStage = "M0" | "M1" | "M2" | "M3";
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface FrozenEndpoint {
  method: HttpMethod;
  path: string;
  stage: ContractStage;
  purpose: string;
}

export const FROZEN_ENDPOINTS: readonly FrozenEndpoint[] = Object.freeze([
  {
    method: "POST",
    path: "/v1/auth/register",
    stage: "M1",
    purpose: "邀请码注册：{invite_code, device_name, recovery_code_hash?} → device_token + refresh_token（D1 只存 SHA-256）",
  },
  {
    method: "POST",
    path: "/v1/auth/refresh",
    stage: "M1",
    purpose: "用 refresh_token 换新 device_token",
  },
  {
    method: "POST",
    path: "/v1/relations/invite",
    stage: "M1",
    purpose: "生成 8 位一次性关系邀请码，10 分钟过期，每账号每 10 分钟最多 5 次",
  },
  {
    method: "POST",
    path: "/v1/relations/accept",
    stage: "M1",
    purpose: "接受邀请码；重放 409，过期/跨关系 403",
  },
  {
    method: "GET",
    path: "/v1/relations",
    stage: "M1",
    purpose: "列出本人关系：[{relation_id, peer, status}]，peer 只含展示名/形象预览",
  },
  {
    method: "DELETE",
    path: "/v1/relations/:id",
    stage: "M1",
    purpose: "解绑关系（revoke，保留审计行），解绑后立即 403",
  },
  {
    method: "PUT",
    path: "/v1/presence",
    stage: "M2",
    purpose: "写 presence 快照（PetPresence allowlist），60s 一次，状态变化即时写",
  },
  {
    method: "GET",
    path: "/v1/presence/:relation_id",
    stage: "M2",
    purpose: "按 relation 读 peer 快照（?since_seq=），90s 无心跳判离线",
  },
  {
    method: "POST",
    path: "/v1/rtc/sessions",
    stage: "M2",
    purpose: "创建 1:1 RTC 会话，下发 3 组公共 STUN，每关系同时最多 1 个 active",
  },
  {
    method: "POST",
    path: "/v1/rtc/sessions/:id/signals",
    stage: "M2",
    purpose: "投递信令 {kind: offer|answer|ice|bye, seq, payload}；SDP ≤8KB / ICE ≤2KB / 总 ≤16KB / TTL 120s",
  },
  {
    method: "GET",
    path: "/v1/rtc/sessions/:id/signals",
    stage: "M2",
    purpose: "按 since_seq 拉取信令（建连期 1 秒轮询，连上即停）",
  },
  {
    method: "POST",
    path: "/v1/rtc/sessions/:id/close",
    stage: "M2",
    purpose: "关闭会话（含回退 relay 与 bye 收尾）",
  },
  {
    method: "GET",
    path: "/v1/reminders",
    stage: "M3",
    purpose: "读取本人提醒配置（只存配置，服务端不调度）",
  },
  {
    method: "PUT",
    path: "/v1/reminders",
    stage: "M3",
    purpose: "写入/更新提醒配置（时间/时区/DND/snooze），执行端为托盘 + 应用内",
  },
  {
    method: "DELETE",
    path: "/v1/reminders/:id",
    stage: "M3",
    purpose: "删除本人提醒配置",
  },
]);

export function endpointLabel(endpoint: FrozenEndpoint): string {
  return `${endpoint.method} ${endpoint.path}`;
}

/* ------------------------------------------------------------------ */
/* 冻结 DTO 形状（M1/M2/M3 实现按此填充，M0 不落库）                     */
/* ------------------------------------------------------------------ */

export interface AuthRegisterRequest {
  invite_code: string;
  device_name: string;
  recovery_code_hash?: string;
}

export interface AuthRegisterResponse {
  account_id: string;
  device_token: string;
  refresh_token: string;
}

export interface AuthRefreshRequest {
  refresh_token: string;
}

export interface AuthRefreshResponse {
  device_token: string;
}

export interface RelationPeerPreview {
  account_id: string;
  display_name: string;
  character_id: PetCharacter;
}

export interface RelationSummary {
  relation_id: string;
  peer: RelationPeerPreview;
  status: "pending" | "active" | "blocked" | "revoked";
}

export interface RelationInviteResponse {
  code: string;
  expires_at: number;
}

export interface RelationAcceptResponse {
  relation_id: string;
  peer: RelationPeerPreview;
}

export interface PresenceViewResponse {
  peer: PetPresence;
}

export interface RtcIceServer {
  urls: string[];
}

export interface RtcSessionCreateRequest {
  relation_id: string;
}

export interface RtcSessionCreateResponse {
  session_id: string;
  ice_servers: RtcIceServer[];
  expires_at: number;
  signal_ttl_seconds: number;
}

export interface RtcSignalAck {
  signal_id: string;
  seq: number;
  expires_at: number;
}

export interface RtcSignalListResponse {
  signals: Array<RtcSignalEnvelope & { signal_id: string }>;
}

export type ReminderKind = "water" | "off_work" | "stand_up";

export interface ReminderConfig {
  reminder_id: string;
  kind: ReminderKind;
  local_time: string;
  repeat_rule: "daily" | "weekdays";
  enabled: boolean;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
  timezone?: string;
  snooze_minutes?: number;
  snooze_max?: number;
  updated_at: number;
}
