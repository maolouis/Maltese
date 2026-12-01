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
import {
  duoRotationTargets,
  filterRotationItemsByEmotion,
} from "../src/petDuoRotationPool.ts";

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

test("同一帧不会同时跨正负情绪（happy/playful 与 sad/scared 不共存）", () => {
  for (const { action, fileName } of allSharedFrames()) {
    const tags = duoFrameEmotions(action, fileName);
    const positive = tags.filter((tag) => tag === "happy" || tag === "playful");
    const negative = tags.filter((tag) => tag === "sad" || tag === "scared");
    assert.ok(
      !(positive.length > 0 && negative.length > 0),
      `${action}/${fileName} 同时标了正向（${positive.join(",")}）与负向（${negative.join(",")}）`,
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

test("relax/趴趴_2 带爱心：只归 happy，不进 comfort / calm 池", () => {
  const tags = duoFrameEmotions("relax", "趴趴_2.gif");
  assert.deepEqual([...tags], ["happy"]);
  for (const emotion of ["comfort", "calm"]) {
    const pool = sharedFramesForEmotion(assets, emotion);
    assert.ok(
      !pool.some((path) => actionOf(path) === "relax" && fileNameOf(path) === "趴趴_2.gif"),
      `趴趴_2 仍在 ${emotion} 池`,
    );
  }
  const relaxCalm = selectDuoFrames(assets, "relax", "calm");
  assert.ok(
    !relaxCalm.some((path) => actionOf(path) === "relax" && fileNameOf(path) === "趴趴_2.gif"),
    "放松状态仍会播到带爱心的趴趴_2",
  );
  const happyPool = sharedFramesForEmotion(assets, "happy");
  assert.ok(
    happyPool.some((path) => actionOf(path) === "relax" && fileNameOf(path) === "趴趴_2.gif"),
    "趴趴_2 应归开心池",
  );
});

test("hide/别看_2 只标 scared：不跨正负，不进躲藏玩闹池", () => {
  const tags = duoFrameEmotions("hide", "别看_2.gif");
  assert.deepEqual([...tags], ["scared"]);
  const hidePlayful = selectDuoFrames(assets, "hide", "playful");
  assert.ok(
    !hidePlayful.some((path) => fileNameOf(path) === "别看_2.gif"),
    "别看_2 仍在躲藏（playful）池",
  );
  const scaredPool = sharedFramesForEmotion(assets, "scared");
  assert.ok(
    scaredPool.some((path) => actionOf(path) === "hide" && fileNameOf(path) === "别看_2.gif"),
    "别看_2 应进害怕池",
  );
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

test("动作优先：摸头 / 吃东西 / 转圈只在目标动作的同情绪池里取帧", () => {
  for (const [action, emotion] of [
    ["pet", "comfort"],
    ["eat", "happy"],
    ["spin", "playful"],
  ]) {
    const frames = selectDuoFrames(assets, action, emotion);
    assert.ok(frames.length > 0, `${action} 没有可用帧`);
    for (const path of frames) {
      assert.ok(isSharedPath(path), `${action} 不应回退单角色：${path}`);
      assert.equal(actionOf(path), action, `${action} 混入了其他动作：${path}`);
      const tags = duoFrameEmotions(actionOf(path), fileNameOf(path));
      assert.ok(tags.includes(emotion), `${path} 不属于 ${emotion}`);
    }
  }

  // 摸头池必须留下真正的摸头帧，而不是被 other-action 的 comfort 帧挤掉。
  const petNames = new Set(selectDuoFrames(assets, "pet", "comfort").map(fileNameOf));
  assert.ok(petNames.has("摸摸头.gif"));
  assert.ok(petNames.has("摸摸头_2.gif"));

  // 目标动作有同情绪帧时，不再把其他动作的同情绪帧拼进来。
  const petComfort = sharedFramesForEmotion(assets, "comfort", "pet");
  assert.ok(petComfort.length > 0);
  assert.ok(petComfort.every((path) => actionOf(path) === "pet"));
  assert.ok(
    sharedFramesForEmotion(assets, "comfort").length > petComfort.length,
    "其他动作确实有 comfort 帧，动作优先应把它们排除",
  );
});

test("idle 多状态轮播：每个状态用自己的动作/情绪，只有 idle 才用 calm idle 池", () => {
  const targets = duoRotationTargets("idle", ["idle", "pet", "eating", "spin", "sleeping"]);
  assert.deepEqual(
    targets.map((target) => target.state),
    ["idle", "pet", "eating", "spin", "sleeping"],
  );
  assert.deepEqual(
    targets.map((target) => target.emotion),
    ["calm", "comfort", "happy", "playful", "calm"],
  );

  const actionOfState = {
    idle: "idle",
    pet: "pet",
    eating: "eat",
    spin: "spin",
    sleeping: "sleep",
  };
  for (const target of targets) {
    const action = actionOfState[target.state];
    const frames = selectDuoFrames(assets, action, target.emotion);
    assert.ok(frames.length > 0, `${target.state} 没有可用帧`);
    for (const path of frames) {
      assert.equal(actionOf(path), action, `${target.state} 用了其他动作的帧：${path}`);
      assert.ok(
        duoFrameEmotions(actionOf(path), fileNameOf(path)).includes(target.emotion),
        `${path} 不属于 ${target.emotion}`,
      );
    }
  }

  // 非 idle 状态只取自己，不会把勾选的多个状态合并进来。
  assert.deepEqual(duoRotationTargets("pet", ["idle", "eating"]), [
    { state: "pet", emotion: "comfort" },
  ]);
  // 剧本场景的显式情绪覆盖所有目标，场景结束后才回到各状态自己的情绪。
  assert.deepEqual(
    duoRotationTargets("idle", ["idle", "pet"], "sad").map((target) => target.emotion),
    ["sad", "sad"],
  );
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

test("旧配置再筛选：整目录保存的同框列表按各状态自己的情绪过滤", () => {
  const legacyItems = (action) =>
    (assets.shared[action] ?? []).map((path) => ({
      id: path,
      src: path,
      name: fileNameOf(path),
    }));
  const legacyConfig = {
    idle: legacyItems("idle"),
    pet: legacyItems("pet"),
    eating: legacyItems("eat"),
    spin: legacyItems("spin"),
  };
  const emotionsOf = (item) => {
    const action = actionOf(item.src);
    if (!action) return null;
    return duoFrameEmotions(action, fileNameOf(item.src));
  };

  const cases = [
    ["idle", "idle", "calm"],
    ["pet", "pet", "comfort"],
    ["eating", "eat", "happy"],
    ["spin", "spin", "playful"],
  ];
  for (const [state, action, emotion] of cases) {
    const items = legacyConfig[state];
    assert.ok(items.length > 0, `${state} 旧配置为空`);
    const kept = filterRotationItemsByEmotion(items, emotion, emotionsOf);
    assert.ok(kept.length > 0, `${state} 按 ${emotion} 筛选后为空`);
    // 摸头 / 待机的旧列表里原本混着爱心、玩闹、难过帧，必须被筛掉。
    if (state === "pet" || state === "idle") {
      assert.ok(kept.length < items.length, `${state} 旧列表没有筛掉跨情绪帧`);
    }
    for (const item of kept) {
      assert.equal(actionOf(item.src), action, `${state} 保留了其他动作的帧：${item.src}`);
      assert.ok(emotionsOf(item).includes(emotion), `${item.src} 不属于 ${emotion}`);
    }
  }

  // 摸头旧列表中的爱心帧（happy）不能留在 comfort 池。
  const petKept = filterRotationItemsByEmotion(legacyConfig.pet, "comfort", emotionsOf);
  assert.ok(!petKept.some((item) => fileNameOf(item.src) === "love2.gif"));
  // 跨情绪 / 无法判定的 `[]` 帧任何状态都不播。
  const excluded = { id: "angry/p11-6.gif", src: "/assets/pets/chars/shared/angry/p11-6.gif", name: "p11-6.gif" };
  for (const emotion of ["sad", "scared", "happy", "playful", "comfort", "calm"]) {
    assert.deepEqual(filterRotationItemsByEmotion([excluded], emotion, emotionsOf), []);
  }
});
