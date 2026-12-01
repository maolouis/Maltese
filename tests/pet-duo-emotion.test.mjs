// T-18：双狗同框素材情绪标签 + 情绪筛选 / 回退策略。
//
// 直接读生成的 shared / xiaobai / xiaojimao 分组清单（Node 26 原生 TS），
// 再用纯函数选择器复算，不依赖 Tauri 运行时。

import assert from "node:assert/strict";
import test from "node:test";

import { PET_CHARACTER_ASSETS_SHARED } from "../src/petCharacterAssets.generated.shared.ts";
import { PET_CHARACTER_ASSETS_XIAOBAI } from "../src/petCharacterAssets.generated.xiaobai.ts";
import { PET_CHARACTER_ASSETS_XIAOJIMAO } from "../src/petCharacterAssets.generated.xiaojimao.ts";
import {
  DUO_EMOTIONS,
  DUO_REVIEW_FRAMES,
  DUO_UNCLASSIFIED_FRAMES,
  STATE_DUO_EMOTIONS,
  duoEmotionForState,
  duoFrameEmotions,
} from "../src/petDuoEmotionTags.ts";
import {
  selectDuoFrames,
  sharedFramesForEmotion,
} from "../src/petDuoEmotionSelect.ts";

const assets = {
  xiaobai: PET_CHARACTER_ASSETS_XIAOBAI,
  xiaojimao: PET_CHARACTER_ASSETS_XIAOJIMAO,
  shared: PET_CHARACTER_ASSETS_SHARED,
};

function fileNameOf(path) {
  const tail = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

function actionOf(path) {
  const parts = path.split("/");
  const at = parts.indexOf("shared");
  return at >= 0 ? parts[at + 1] : "";
}

function allSharedFrames() {
  return Object.entries(PET_CHARACTER_ASSETS_SHARED).flatMap(([action, paths]) =>
    paths.map((path) => ({ action, path, fileName: fileNameOf(path) })),
  );
}

function isSharedPath(path) {
  return path.includes("/chars/shared/");
}

// ---------------------------------------------------------------------------
// 标签完整性
// ---------------------------------------------------------------------------

test("每一个 shared 帧都有情绪标签，或明确列入「跨情绪/无法判定」", () => {
  const frames = allSharedFrames();
  assert.equal(frames.length, 152, "shared 分组应为 152 张");
  for (const { action, fileName } of frames) {
    const key = `${action}/${fileName}`;
    const tags = duoFrameEmotions(action, fileName);
    if (tags.length === 0) {
      assert.ok(
        DUO_UNCLASSIFIED_FRAMES.includes(key),
        `${key} 没有标签，也不在 DUO_UNCLASSIFIED_FRAMES 里`,
      );
    }
  }
});

test("任务要求的四类情绪都至少有素材：悲伤 / 安慰 / 开心 / 玩闹", () => {
  for (const emotion of ["sad", "comfort", "happy", "playful"]) {
    const frames = sharedFramesForEmotion(assets, emotion);
    assert.ok(frames.length > 0, `${emotion} 没有任何同框帧`);
  }
});

test("同一帧不会同时跨正负情绪（happy 不能和 sad/scared 共存）", () => {
  for (const { action, fileName } of allSharedFrames()) {
    const tags = duoFrameEmotions(action, fileName);
    assert.ok(
      !(tags.includes("happy") && (tags.includes("sad") || tags.includes("scared"))),
      `${action}/${fileName} 同时标了 happy 与 sad/scared：${tags.join(",")}`,
    );
  }
});

test("带爱心的帧不进入 sad / comfort 池，难过场景不会出现发射爱心", () => {
  const sadPool = sharedFramesForEmotion(assets, "sad");
  const comfortPool = sharedFramesForEmotion(assets, "comfort");
  for (const path of [...sadPool, ...comfortPool]) {
    const fileName = fileNameOf(path);
    const tags = duoFrameEmotions(actionOf(path), fileName);
    assert.ok(!tags.includes("happy"), `${fileName} 是 happy 帧，却进了难过/安慰池`);
  }
});

test("每个状态的情绪值都在合法集合里", () => {
  for (const [state, emotion] of Object.entries(STATE_DUO_EMOTIONS)) {
    if (emotion === null) continue;
    assert.ok(DUO_EMOTIONS.includes(emotion), `${state} 的情绪值非法：${emotion}`);
  }
});

test("复核清单指向真实存在的 shared 帧", () => {
  for (const { frame } of DUO_REVIEW_FRAMES) {
    const action = frame.split("/")[0];
    const fileName = frame.slice(action.length + 1);
    const paths = PET_CHARACTER_ASSETS_SHARED[action] ?? [];
    assert.ok(
      paths.some((path) => fileNameOf(path) === fileName),
      `复核帧不存在：${frame}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 状态选择 / 回退
// ---------------------------------------------------------------------------

test("难过状态（cry）只取 sad 同框帧，不会混入 happy/playful", () => {
  const frames = selectDuoFrames(assets, "cry", duoEmotionForState("cry"));
  assert.ok(frames.length > 0);
  for (const path of frames) {
    assert.ok(isSharedPath(path), `cry 不应回退到单角色（${path}）`);
    const fileName = fileNameOf(path);
    const tags = duoFrameEmotions(actionOf(path), fileName);
    assert.ok(tags.includes("sad"), `${fileName} 不是 sad 帧`);
  }
});

test("安慰状态（pet）只取 comfort 同框帧，不会取到爱心 happy 帧", () => {
  const frames = selectDuoFrames(assets, "pet", duoEmotionForState("pet"));
  assert.ok(frames.length > 0);
  for (const path of frames) {
    const fileName = fileNameOf(path);
    const tags = duoFrameEmotions(actionOf(path), fileName);
    assert.ok(tags.includes("comfort"), `${fileName} 不在 comfort 池`);
  }
});

test("开心 / 玩闹状态各自只取对应情绪的同框帧", () => {
  for (const [action, emotion] of [
    ["happy", "happy"],
    ["hop", "happy"],
    ["play", "playful"],
    ["spin", "playful"],
  ]) {
    const frames = selectDuoFrames(assets, action, emotion);
    assert.ok(frames.length > 0, `${action} 没有可用帧`);
    for (const path of frames) {
      const fileName = fileNameOf(path);
      const tags = duoFrameEmotions(actionOf(path), fileName);
      assert.ok(tags.includes(emotion), `${fileName} 不属于 ${emotion}`);
    }
  }
});

test("生气状态（angry）没有可靠同框帧：回退单角色同动作帧，绝不播打人同框帧", () => {
  const frames = selectDuoFrames(assets, "angry", duoEmotionForState("angry"));
  assert.ok(frames.length > 0);
  assert.ok(frames.every((path) => !isSharedPath(path)), "angry 必须回退单角色帧");
  const singleAngry = new Set([
    ...(PET_CHARACTER_ASSETS_XIAOBAI.angry ?? []),
    ...(PET_CHARACTER_ASSETS_XIAOJIMAO.angry ?? []),
  ]);
  for (const path of frames) assert.ok(singleAngry.has(path), `不是单角色 angry 帧：${path}`);
});

test("情绪缺素材时回退单角色同动作帧，不拿别的情绪凑数", () => {
  // shared 没有 peek 帧：listening 选 calm，应该退到小白/小鸡毛的 peek 帧或 calm 安全帧，
  // 但绝不能混入 playful 的同框帧。
  const frames = selectDuoFrames(assets, "peek", "calm");
  assert.ok(frames.length > 0);
  for (const path of frames) {
    if (isSharedPath(path)) {
      const fileName = fileNameOf(path);
      const tags = duoFrameEmotions(actionOf(path), fileName);
      assert.ok(tags.includes("calm"), `${fileName} 不是 calm 帧`);
    } else {
      assert.ok(
        (PET_CHARACTER_ASSETS_XIAOBAI.peek ?? []).includes(path)
        || (PET_CHARACTER_ASSETS_XIAOJIMAO.peek ?? []).includes(path),
        `回退到了非 peek 单角色帧：${path}`,
      );
    }
  }
});

test("idle 使用 calm 池：不会随机到干杯/欢呼/烟花等偏欢快帧", () => {
  const frames = selectDuoFrames(assets, "idle", duoEmotionForState("idle"));
  assert.ok(frames.length > 0);
  const playfulHappy = ["干杯.gif", "欢呼.gif", "烟花.gif", "normal2.gif"];
  for (const path of frames) {
    const fileName = fileNameOf(path);
    assert.ok(!playfulHappy.includes(fileName), `idle 出现偏欢快帧：${fileName}`);
  }
});

test("选择结果顺序稳定（同一输入两次一致）", () => {
  const first = selectDuoFrames(assets, "cry", "sad");
  const second = selectDuoFrames(assets, "cry", "sad");
  assert.deepEqual(first, second);
});
