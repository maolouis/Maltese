export type IslandResetInvoke = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export function shouldResetOnLockCornerChange(
  previous: string | null,
  current: string,
): boolean {
  if (previous === current) return false;
  // 首次加载时只有选了四角才需要重新落位；默认底部居中要保留用户拖过的位置。
  return !(previous === null && !current);
}

/**
 * 执行原生桌宠复位：
 * 1) 仅在 marginY 偏离默认值时补一次布局同步，避免触发多余几何跳转；
 * 2) 清理前端缓存位置，再按当前 lockCorner 走锁角或回默认锚点。
 */
export async function runNativeIslandReset(params: {
  invoke: IslandResetInvoke;
  lockCorner: string;
  marginY: number;
  defaultMarginY: number;
  syncNativeLayout: () => Promise<void>;
  clearStoredPosition: () => void;
}): Promise<void> {
  if (params.marginY !== params.defaultMarginY) {
    await params.syncNativeLayout();
  }
  params.clearStoredPosition();
  if (params.lockCorner) {
    await params.invoke("lock_island_corner", { corner: params.lockCorner });
  } else {
    await params.invoke("reset_island_position");
  }
}
