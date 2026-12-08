// 豆包 CLI 模型清单：后端 `doubao_model_catalog` 的轻量客户端。
//
// T-35：模型设置不再让用户盲填自由文本，而是从 CLI 实际可用列表里搜/选；
// 空值 = 跟随 CLI 默认（最稳）。设置页与聊天栏共用一份模块级快照，
// 避免两处各拉一次 `doubao model list`。
//
// 这里只放纯逻辑 + 一个 hook，UI 在 `DoubaoModelPicker.tsx`；
// PetChat.tsx / App.tsx 不再承担模型清单的状态。

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** `doubao model list` 里的一个模型（后端已解析成 camelCase）。 */
export type DoubaoModelEntry = {
  id: string;
  name: string;
  /** 该模型实际支持的推理强度（如 GLM 5.4 只有 low/high/max）。 */
  efforts: string[];
  defaultEffort: string;
  isDefault: boolean;
};

/** `doubao_model_catalog` 的返回：失败时 models 为空/过期缓存 + error 说明。 */
export type DoubaoModelCatalog = {
  models: DoubaoModelEntry[];
  error: string | null;
  fromCache: boolean;
  stale: boolean;
  fetchedAtMs: number;
};

export type DoubaoCatalogStatus = "idle" | "loading" | "ready" | "error";

export type DoubaoCatalogSnapshot = {
  status: DoubaoCatalogStatus;
  catalog: DoubaoModelCatalog | null;
  error: string | null;
};

const EMPTY_SNAPSHOT: DoubaoCatalogSnapshot = { status: "idle", catalog: null, error: null };

let snapshot: DoubaoCatalogSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<(next: DoubaoCatalogSnapshot) => void>();

function publish(next: DoubaoCatalogSnapshot): DoubaoCatalogSnapshot {
  snapshot = next;
  for (const listener of listeners) listener(next);
  return next;
}

export function doubaoCatalogSnapshot(): DoubaoCatalogSnapshot {
  return snapshot;
}

/** 拉一次模型清单（`force=true` 忽略后端 3 分钟缓存）。永不抛错，失败落在 error 上。 */
export async function loadDoubaoModelCatalog(force = false): Promise<DoubaoCatalogSnapshot> {
  publish({ ...snapshot, status: "loading" });
  try {
    const catalog = await invoke<DoubaoModelCatalog>("doubao_model_catalog", {
      forceRefresh: force,
    });
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    return publish({
      status: models.length > 0 ? "ready" : "error",
      catalog: { ...catalog, models, error: catalog?.error ?? null },
      error: catalog?.error ?? (models.length === 0 ? "豆包 CLI 没有返回可用模型。" : null),
    });
  } catch (error) {
    return publish({ status: "error", catalog: null, error: String(error) });
  }
}

/**
 * 组件用：切到豆包后端时才拉清单；同一模块内共享，多个组件不会重复拉。
 * 已有过期清单（error + models）时保留展示，只有完全没数据才自动重试一次。
 */
export function useDoubaoModelCatalog(active: boolean): DoubaoCatalogSnapshot {
  const [state, setState] = useState<DoubaoCatalogSnapshot>(snapshot);
  useEffect(() => {
    listeners.add(setState);
    setState(snapshot);
    if (active && (snapshot.status === "idle" || (snapshot.status === "error" && !snapshot.catalog))) {
      void loadDoubaoModelCatalog(false);
    }
    return () => {
      listeners.delete(setState);
    };
  }, [active]);
  return state;
}

/** 按 id 或显示名查找模型（旧配置里存的是名字，也要能认出来）。 */
export function findDoubaoModel(
  models: DoubaoModelEntry[],
  value: string,
): DoubaoModelEntry | undefined {
  const requested = value.trim().toLowerCase();
  if (!requested) return undefined;
  return models.find(
    (model) => model.id.toLowerCase() === requested || model.name.trim().toLowerCase() === requested,
  );
}

/** 聊天栏 chip / 设置页的展示文案：留空 = CLI 默认；不认识的值原样显示。 */
export function doubaoModelLabel(models: DoubaoModelEntry[], value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "CLI 默认模型";
  return findDoubaoModel(models, trimmed)?.name ?? trimmed;
}

/** 搜索：名称或 ID 包含关键字（忽略大小写）。 */
export function filterDoubaoModels(
  models: DoubaoModelEntry[],
  query: string,
): DoubaoModelEntry[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return models;
  return models.filter(
    (model) =>
      model.name.toLowerCase().includes(keyword) || model.id.toLowerCase().includes(keyword),
  );
}

/** 当前所选模型实际支持的档位；留空/未知返回 undefined（不做限制）。 */
export function doubaoModelEfforts(
  models: DoubaoModelEntry[],
  value: string,
): string[] | undefined {
  return findDoubaoModel(models, value)?.efforts;
}

/** 强度档位的支持提示：选中了模型不支持的档位时，说明会自动跟随 CLI。 */
export function effortSupportHint(effort: string, supported: string[] | undefined): string {
  if (!effort || !supported) return "";
  return supported.includes(effort) ? "" : "当前模型不支持该档位，将自动跟随 CLI";
}

/** 所选模型支持的档位文案（用于设置页/聊天栏的说明行）。 */
export function effortSupportSummary(supported: string[] | undefined): string {
  if (!supported) return "";
  if (supported.length === 0) return "该模型没有声明推理强度，强度将跟随 CLI。";
  return `该模型支持：${supported.join(" / ")}；其他档位会自动跟随 CLI、不会报错。`;
}

/** 当前值是否已不在 CLI 列表里（模型可能被下线/改名）。 */
export function isModelMissing(models: DoubaoModelEntry[], value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && !findDoubaoModel(models, trimmed);
}

/** 模型清单的简短状态说明（设置页展示）。 */
export function catalogStatusText(state: DoubaoCatalogSnapshot): string {
  const models = state.catalog?.models ?? [];
  if (models.length > 0) {
    const suffix = state.catalog?.stale ? "（缓存，可能过期）" : "";
    return `已从豆包 CLI 读取 ${models.length} 个可用模型${suffix}。`;
  }
  if (state.status === "loading") return "正在读取豆包 CLI 模型列表…";
  return `读不到豆包 CLI 模型列表：${state.error || "未知原因"}。已留空走 CLI 默认，聊天不受影响。`;
}
