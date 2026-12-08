// 插件设置意图总线。
//
// 插件卡片点「设置」时只发一个意图：目标插件 id + 分区 + 递增 nonce。真正的
// 设置 UI 留在插件组件里（`usePluginSettingsRequest` 收到后展开、滚动、聚焦）。
// 同窗口用模块内 pending + 自定义事件；跨窗口（独立插件窗口）由 Rust payload
// 携带 `section`，窗口内的 PluginWindow 再调 `requestPluginSettings`。
import { useSyncExternalStore } from "react";

export const PLUGIN_SETTINGS_REQUEST_EVENT = "maltese-plugin-settings-request";

export type PluginSettingsRequest = {
  pluginId: string;
  section: string;
  nonce: number;
};

const pending = new Map<string, PluginSettingsRequest>();
const listeners = new Set<() => void>();
let counter = 0;
let revision = 0;

function notify() {
  revision += 1;
  for (const listener of listeners) listener();
}

function normalizeSection(section: string | null | undefined): string {
  const value = section?.trim();
  return value ? value : "settings";
}

/**
 * 请求打开某个插件的设置区。返回本次请求，方便调用方记录 nonce；
 * 同一插件重复请求会覆盖旧 pending，nonce 递增，组件可据此重新聚焦。
 */
export function requestPluginSettings(
  pluginId: string,
  section: string | null = "settings",
): PluginSettingsRequest | null {
  const id = pluginId.trim();
  if (!id) return null;
  const request: PluginSettingsRequest = {
    pluginId: id,
    section: normalizeSection(section),
    nonce: (counter += 1),
  };
  pending.set(id, request);
  notify();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGIN_SETTINGS_REQUEST_EVENT, { detail: request }));
  }
  return request;
}

export function getPluginSettingsRequest(pluginId: string): PluginSettingsRequest | null {
  return pending.get(pluginId) ?? null;
}

export function subscribePluginSettingsRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getRevision(): number {
  return revision;
}

/** 组件订阅自己插件的设置意图；没有请求时为 null。 */
export function usePluginSettingsRequest(pluginId: string): PluginSettingsRequest | null {
  return useSyncExternalStore(
    subscribePluginSettingsRequests,
    () => pending.get(pluginId) ?? null,
    () => pending.get(pluginId) ?? null,
  );
}

/**
 * 消费请求。传 nonce 时只清掉同一次请求，避免组件拿到旧 nonce 误清新请求；
 * 消费后再次进入页面不会重复自动打开设置。
 */
export function consumePluginSettingsRequest(pluginId: string, nonce?: number): boolean {
  const current = pending.get(pluginId);
  if (!current) return false;
  if (typeof nonce === "number" && current.nonce !== nonce) return false;
  pending.delete(pluginId);
  notify();
  return true;
}

/** 测试与卸载清理用：清空全部 pending，不改变已挂载组件以外的状态。 */
export function clearPluginSettingsRequests() {
  if (pending.size === 0) return;
  pending.clear();
  notify();
}

/** 仅测试用：让 nonce 从已知值开始，避免用例之间互相影响。 */
export function resetPluginSettingsRequestStateForTests() {
  pending.clear();
  counter = 0;
  revision = 0;
  notify();
}

export function getPluginSettingsRequestRevision(): number {
  return getRevision();
}
