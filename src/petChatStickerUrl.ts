import { petAssetUrl } from "./petAssetBase";
import { PET_CHARACTER_ASSETS } from "./petCharacterAssets.generated";
import { stickerPoolOrder, type StickerId } from "./chatSticker";

/**
 * 表情包 id → 素材 GIF 地址：微博 stickers 池（部分 id）→ 当前角色 → duo 回退
 * shared→xiaobai。缺素材/异常返回 null（静默忽略，绝不显示破图）。
 *
 * 抽到独立模块是为了让 PetChat.tsx 不再背着素材解析细节（900 行预算）。
 */
export function stickerUrlFor(
  id: StickerId | null | undefined,
  character: string,
): string | null {
  if (!id) return null;
  try {
    for (const pool of stickerPoolOrder(id, character)) {
      const frames = PET_CHARACTER_ASSETS[pool.group]?.[pool.action] ?? [];
      const first = frames[0];
      if (first) return petAssetUrl(first);
    }
    return null;
  } catch {
    return null;
  }
}
