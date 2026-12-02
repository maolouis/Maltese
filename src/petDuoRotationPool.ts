// 待机轮播的多状态合并 + 旧配置再筛选（纯函数，node --test 可直接读）。
//
// T-18 修复：用户在设置页勾选多个状态做待机轮播时，**每个状态用自己的动作/情绪语义**
// （摸头 → comfort、吃东西 → happy、转圈 → playful……）；只有明确勾选 `idle`
// 才使用 calm idle 池，不能把 idle 的 calm 套到所有勾选状态上。
//
// 旧版保存的 duo 配置可能是「整个同框池」，读取时按当前状态的情绪再筛一遍：
// 跨情绪帧和标 `[]` 的帧一律不播，用户自定义 GIF 不受影响。

import { type DuoEmotion, duoEmotionForState } from "./petDuoEmotionTags.ts";

export type DuoRotationTarget = {
  state: string;
  emotion: DuoEmotion | null;
};

/**
 * 一次轮播实际要取哪些「状态 + 情绪」。
 *
 * - 非 idle 状态：只取自己，情绪来自 `override`（剧本场景）或状态默认；
 * - idle 且勾选了多个状态：逐个状态取自己的情绪，idle 自己才是 calm；
 * - `override` 存在（剧本场景情绪）时统一用它，场景结束后回到各状态自己的情绪。
 */
export function duoRotationTargets(
  state: string,
  rotationStates?: string[],
  override?: DuoEmotion | null,
): DuoRotationTarget[] {
  const states =
    state === "idle" && rotationStates && rotationStates.length > 0
      ? [...new Set(rotationStates)]
      : [state];
  return states.map((target) => ({
    state: target,
    emotion: override ?? duoEmotionForState(target),
  }));
}

/**
 * 按情绪过滤已保存的轮播条目。
 *
 * `emotionsOf` 返回 `null` 表示「不是内置同框条目」（自定义 GIF / 单角色素材），保持原样；
 * 返回 `[]` 表示跨情绪 / 无法判定的同框帧，任何情绪下都不播。
 */
export function filterRotationItemsByEmotion<T>(
  items: readonly T[],
  emotion: DuoEmotion | null,
  emotionsOf: (item: T) => readonly DuoEmotion[] | null,
): T[] {
  return items.filter((item) => {
    const emotions = emotionsOf(item);
    if (emotions === null) return true;
    if (emotion === null || emotions.length === 0) return false;
    return emotions.includes(emotion);
  });
}
