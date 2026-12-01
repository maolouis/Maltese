// 双狗同框素材的情绪选择（纯函数，便于 node --test 直接单测）。
//
// 规则（T-18）：
// 1. 必须优先取「同一情绪」的 shared 帧：同动作 > 其他动作；
// 2. 某情绪没有 shared 帧时，退回**同动作的单角色帧**（小白 → 小鸡毛），
//    不拿别的情绪的同框帧凑数；
// 3. 单角色也没有时，用 shared 的 calm 安全帧；最后才用小白 idle 兜底；
// 4. `emotion = null`（例如生气状态）表示同框池没有可靠素材，直接走单角色。

import {
  type DuoEmotion,
  duoFrameEmotions,
} from "./petDuoEmotionTags.ts";

type AssetPools = Record<string, Record<string, string[]>>;

function decodeTail(path: string): string {
  const tail = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

function sharedActions(assets: AssetPools): string[] {
  return Object.keys(assets.shared ?? {}).sort();
}

/** shared 池里所有带该情绪的帧；同动作优先，其余按动作名排序，保证顺序稳定。 */
export function sharedFramesForEmotion(
  assets: AssetPools,
  emotion: DuoEmotion,
  preferredAction?: string,
): string[] {
  const picked: string[] = [];
  const seen = new Set<string>();
  const remember = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    picked.push(path);
  };
  const collectAction = (action: string) => {
    for (const path of assets.shared?.[action] ?? []) {
      const fileName = decodeTail(path);
      if (duoFrameEmotions(action, fileName).includes(emotion)) remember(path);
    }
  };

  if (preferredAction) collectAction(preferredAction);
  for (const action of sharedActions(assets)) {
    if (action !== preferredAction) collectAction(action);
  }
  return picked;
}

/** 同动作的单角色帧（只取 exact action，不沿回退链跳到别的情绪动作）。 */
function exactSingleCharacterFrames(assets: AssetPools, action: string): string[] {
  for (const character of ["xiaobai", "xiaojimao"]) {
    const frames = assets[character]?.[action] ?? [];
    if (frames.length > 0) return frames;
  }
  return [];
}

function safeDefaultFrames(assets: AssetPools): string[] {
  const calm = sharedFramesForEmotion(assets, "calm");
  if (calm.length > 0) return calm;
  const xiaobaiIdle = assets.xiaobai?.idle ?? [];
  if (xiaobaiIdle.length > 0) return xiaobaiIdle;
  return assets.xiaojimao?.idle ?? [];
}

/**
 * 某个动作/情绪下的 duo 帧：返回的数组要么全部属于同一情绪，要么是单角色帧，
 * 不会把多个情绪的同框帧拼在一起。
 */
export function selectDuoFrames(
  assets: AssetPools,
  action: string,
  emotion: DuoEmotion | null,
): string[] {
  if (emotion) {
    const shared = sharedFramesForEmotion(assets, emotion, action);
    if (shared.length > 0) return shared;
  }
  const single = exactSingleCharacterFrames(assets, action);
  if (single.length > 0) return single;
  return safeDefaultFrames(assets);
}

/** 剧本场景直接按情绪取同框帧（没有同情绪帧时用 calm 安全帧）。 */
export function selectDuoEmotionFrames(assets: AssetPools, emotion: DuoEmotion): string[] {
  const shared = sharedFramesForEmotion(assets, emotion);
  if (shared.length > 0) return shared;
  return safeDefaultFrames(assets);
}
