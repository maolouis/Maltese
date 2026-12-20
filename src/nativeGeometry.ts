// T-60 切片 A：几何权威（唯一狗槽 + 面板四向紧贴）的 IPC 契约。
//
// Rust 侧 `src-tauri/src/geometry_authority.rs` 与 `src-tauri/src/panel_placement.rs`。
// 约定：这里所有矩形都是**屏幕物理像素**，含负坐标屏；前端只上报可见内容尺寸与 inset，
// **永远不上报、也不写狗位置**。

import { invoke, isTauri } from "@tauri-apps/api/core";

export type PlacementSide = "left" | "right" | "above" | "below";

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 唯一权威狗槽；`epoch` 单调递增，过期 epoch 的写入/测量都会被 Rust 丢弃。 */
export interface DogSlot {
  visualRect: PhysicalRect;
  monitorKey: string;
  dpi: number;
  epoch: number;
  actionBoxKey: string;
}

export interface GeometryMonitorView {
  key: string;
  /** safe work area（已扣除固定任务栏）。 */
  work: PhysicalRect;
  dpi: number;
  /** false = 持久化的显示器指纹已失效，这里是主屏兜底。 */
  resolved: boolean;
}

export interface GeometryStatus {
  slot: DogSlot;
  epoch: number;
  issuedEpoch: number;
  commits: number;
  rejected: number;
  nativePetRenderer: boolean;
  ownership: { owner: 'legacy' | 'native' | 'transition'; handoff: boolean; allowDomReport: boolean };
  authorityLogging: boolean;
  gapDip: number;
  monitor: GeometryMonitorView | null;
}

export interface PanelPlacement {
  side: PlacementSide;
  /** 窗口矩形（内容 + inset）。 */
  rect: PhysicalRect;
  /** 真正可见的内容矩形。 */
  content: PhysicalRect;
  /** 狗视觉边到内容边的实际间距（物理像素）。 */
  gapPx: number;
  fits: boolean;
  overflowPx: number;
  overlapPx: number;
  mainClamped: boolean;
}

export interface PanelPlan {
  preferred: PlacementSide;
  gapPx: number;
  gapDip: number;
  /** 四向都放不下：调用方必须滚动/缩小内容，绝不能挪狗。 */
  degraded: boolean;
  candidates: PanelPlacement[];
  chosen: PanelPlacement;
}

export interface PanelPlanResponse {
  /** true = epoch 过期，`plan` 为 null，必须丢弃本次结果。 */
  stale: boolean;
  epoch: number;
  slot: DogSlot;
  monitor: GeometryMonitorView | null;
  plan: PanelPlan | null;
}

export interface PanelMetricsRequest {
  /** 上报前用 `getGeometryStatus()` 取的 epoch。 */
  epoch?: number | null;
  /** 可见内容尺寸（CSS px）。 */
  contentWidth: number;
  contentHeight: number;
  /** 内容在窗口内的 inset（CSS px），阴影/外边距放这里。 */
  insets?: { left?: number; top?: number; right?: number; bottom?: number };
  preferred?: PlacementSide;
  dpi?: number;
}

/** 读权威狗槽，同时让 Rust 把当前窗口实际位置镜像进去。 */
export async function getGeometryStatus(): Promise<GeometryStatus | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<GeometryStatus>("get_geometry_status");
  } catch (error) {
    console.error("get_geometry_status failed", error);
    return null;
  }
}

/**
 * 上报面板可见内容尺寸，拿到四向候选与选中方案。
 * **纯计算**：Rust 不会移动任何窗口，落位由切片 C 的窗口生命周期执行。
 */
export async function reportPanelMetrics(
  request: PanelMetricsRequest,
): Promise<PanelPlanResponse | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<PanelPlanResponse>("report_panel_metrics", {
      epoch: request.epoch ?? null,
      contentWidth: request.contentWidth,
      contentHeight: request.contentHeight,
      insetLeft: request.insets?.left ?? undefined,
      insetTop: request.insets?.top ?? undefined,
      insetRight: request.insets?.right ?? undefined,
      insetBottom: request.insets?.bottom ?? undefined,
      preferred: request.preferred ?? undefined,
      dpi: request.dpi ?? undefined,
    });
  } catch (error) {
    console.error("report_panel_metrics failed", error);
    return null;
  }
}
