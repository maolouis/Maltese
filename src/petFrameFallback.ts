// 表情帧加载失败时的内置回退（T-67）：只回退一次，避免坏 URL 反复触发 onError 死循环。
// 覆盖层帧（插件目录里的 GIF）可能被用户在扫描后删掉/移动，加载失败时无缝切回内置帧。

export type FrameFallbackImage = {
  src: string;
  dataset: { fallbackApplied?: string };
};

/** onError 调用：首次失败切到 fallbackSrc；返回是否已应用回退。 */
export function applyBuiltinFrameFallback(
  image: FrameFallbackImage,
  fallbackSrc: string | null | undefined,
): boolean {
  if (image.dataset.fallbackApplied === "1") return false;
  image.dataset.fallbackApplied = "1";
  if (!fallbackSrc || fallbackSrc === image.src) return false;
  image.src = fallbackSrc;
  return true;
}

/** onLoad 调用：图片正常加载后清掉回退标记，下一次 src 变化失败时仍可回退。 */
export function clearFrameFallback(image: Pick<FrameFallbackImage, "dataset">): void {
  delete image.dataset.fallbackApplied;
}