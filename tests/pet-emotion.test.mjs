import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ACTIVITY_KIND_MOODS,
  ANNOTATABLE_PET_MOODS,
  EMOTION_STATE_WEIGHTS,
  NATIVE_FRAME_HINT_LIMIT,
  NATIVE_PET_STATES,
  PET_EMOTIONS,
  PET_MOODS,
  PET_MOOD_ALIASES,
  PET_MOOD_LABELS,
  STICKER_MOOD_MAP,
  activityKindToMood,
  activityKindToState,
  buildNativePetStateHint,
  inferPetMood,
  isNativePetState,
  isPetMood,
  moodToDuoEmotion,
  moodToPetEmotion,
  normalizeNativeFrameHints,
  normalizePetMood,
  petEmotionToMood,
  petMoodFromLabel,
  pickStateForMood,
  resolveSceneMood,
  stickerIdToMood,
} from "../src/petEmotion.ts";
import { DUO_EMOTIONS } from "../src/petDuoEmotionTags.ts";
import {
  inferPetEmotion,
  interactionForMood,
  parsePetReply,
} from "../src/petInteractions.ts";
import { PET_STATES } from "../src/petTypes.ts";

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

test("T-62 词表：PetMood 与 DuoEmotion / 旧 PetEmotion 对齐", () => {
  assert.deepEqual(PET_MOODS, [
    "happy",
    "playful",
    "calm",
    "comfort",
    "sad",
    "scared",
    "angry",
    "neutral",
  ]);
  assert.equal(ANNOTATABLE_PET_MOODS.length, 7);
  assert.equal(ANNOTATABLE_PET_MOODS.includes("neutral"), false);
  for (const mood of PET_MOODS) {
    assert.equal(typeof PET_MOOD_LABELS[mood], "string");
    assert.ok(PET_MOOD_LABELS[mood].length > 0);
  }
  for (const emotion of DUO_EMOTIONS) {
    assert.ok(PET_MOODS.includes(emotion), `DuoEmotion ${emotion} 必须仍在 PetMood 词表`);
    assert.equal(moodToDuoEmotion(emotion), emotion);
  }
  assert.equal(moodToDuoEmotion("angry"), null, "duo 无 angry 情绪帧，返回 null 走单角色回退");
  assert.equal(moodToDuoEmotion("neutral"), null);
  assert.equal(moodToDuoEmotion("bogus"), null);

  assert.equal(isPetMood("happy"), true);
  assert.equal(isPetMood("neutral"), true);
  assert.equal(isPetMood("excited"), false);
  assert.equal(isPetMood(null), false);
  assert.equal(petMoodFromLabel("  HAPPY "), "happy");
  assert.equal(petMoodFromLabel("治愈"), "comfort");
  assert.equal(petMoodFromLabel("unknown-mood"), null);
  assert.equal(normalizePetMood("unknown-mood"), "neutral");
  assert.equal(normalizePetMood(undefined), "neutral");
  assert.equal(normalizePetMood(123), "neutral");
  assert.equal(Object.keys(PET_MOOD_ALIASES).length >= 40, true);

  assert.deepEqual([...PET_EMOTIONS], [
    "happy",
    "comfort",
    "encourage",
    "curious",
    "surprised",
    "sleepy",
    "celebrate",
    "listen",
  ]);
  assert.equal(petEmotionToMood("celebrate"), "happy");
  assert.equal(petEmotionToMood("encourage"), "comfort");
  assert.equal(petEmotionToMood("listen"), "comfort");
  assert.equal(petEmotionToMood("curious"), "calm");
  assert.equal(petEmotionToMood("sleepy"), "calm");
  assert.equal(petEmotionToMood("surprised"), "playful");
  assert.equal(petEmotionToMood("unknown"), "neutral");
});

test("T-62 权重表：只使用既有标准 state，neutral 不产生覆盖", () => {
  assert.deepEqual(EMOTION_STATE_WEIGHTS.neutral, []);
  for (const mood of PET_MOODS) {
    const entries = EMOTION_STATE_WEIGHTS[mood];
    assert.ok(Array.isArray(entries));
    let last = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      assert.ok(PET_STATES.includes(entry.state), `未知 state ${entry.state}`);
      assert.ok(entry.weight > 0 && entry.weight <= 1);
      assert.ok(entry.weight <= last, `${mood} 权重表应按权重降序`);
      last = entry.weight;
    }
  }
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.happy.map((entry) => entry.state),
    ["happy", "celebrate", "love", "play"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.playful.map((entry) => entry.state),
    ["play", "chase", "spin", "peek", "happy"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.calm.map((entry) => entry.state),
    ["relax", "idle", "chin", "peek"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.comfort.map((entry) => entry.state),
    ["pet", "love", "chin", "relax"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.sad.map((entry) => entry.state),
    ["relax", "cry", "pet", "chin"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.scared.map((entry) => entry.state),
    ["scared", "hide", "peek"],
  );
  assert.deepEqual(
    EMOTION_STATE_WEIGHTS.angry.map((entry) => entry.state),
    ["angry", "scared"],
  );
});

test("T-62 T-67 兼容：12 个内置表情映射与插件 overrides", () => {
  const expected = {
    happy: "happy",
    celebrate: "happy",
    love: "happy",
    pet: "comfort",
    play: "playful",
    sleeping: "calm",
    eating: "happy",
    chin: "comfort",
    peek: "calm",
    cry: "sad",
    angry: "angry",
    relax: "calm",
  };
  assert.deepEqual({ ...STICKER_MOOD_MAP }, expected);
  for (const [id, mood] of Object.entries(expected)) {
    assert.equal(stickerIdToMood(id), mood, `sticker ${id}`);
    assert.equal(stickerIdToMood(` ${id.toUpperCase()} `), mood, `sticker 大小写/空白 ${id}`);
  }
  assert.equal(stickerIdToMood("peek", { peek: "playful" }), "playful");
  assert.equal(stickerIdToMood("peek"), "calm");
  assert.equal(stickerIdToMood("unknown-sticker"), "neutral");
  assert.equal(stickerIdToMood(""), "neutral");
  // T-67 插件新增 sticker id 不需要改主程序映射表。
  const pluginOverrides = { "plugin-sticker-a": "comfort", "plugin-sticker-b": "playful" };
  assert.equal(stickerIdToMood("plugin-sticker-a", { overrides: pluginOverrides }), "comfort");
  assert.equal(stickerIdToMood("PLUGIN-STICKER-B", { overrides: pluginOverrides }), "playful");
  assert.equal(stickerIdToMood("plugin-sticker-c", { overrides: pluginOverrides }), "neutral");
  // 插件 manifest 里 emotionMap 的 key 必须是可标注情绪（neutral 不可标注）。
  for (const mood of ANNOTATABLE_PET_MOODS) {
    assert.equal(isPetMood(mood), true);
    assert.equal(moodToDuoEmotion(mood) !== null, mood !== "angry");
  }
});

test("T-62 T-60 兼容：原生 state hints 的标准化与安全过滤", () => {
  assert.equal(NATIVE_PET_STATES.length, 25);
  assert.equal(isNativePetState("resting"), true);
  assert.equal(isNativePetState("happy"), true);
  assert.equal(isNativePetState("hacked"), false);

  assert.deepEqual(
    buildNativePetStateHint({
      state: "happy",
      mood: "happy",
      frameHints: [
        "/assets/pets/chars/xiaobai/happy/p1.gif",
        "assets/pets/chars/xiaobai/happy/p1.gif",
        "../etc/passwd",
        "https://evil.example/a.gif",
        "assets/pets/../secret.gif",
        "assets/pets/chars/xiaobai/happy/p3.gif?x=1",
        "C:/assets/pets/a.gif",
        "assets/pets/chars/xiaobai/happy/p2.gif",
      ],
      ttlMs: 4200,
    }),
    {
      state: "happy",
      mood: "happy",
      frameHints: [
        "assets/pets/chars/xiaobai/happy/p1.gif",
        "assets/pets/chars/xiaobai/happy/p2.gif",
      ],
      ttlMs: 4200,
    },
  );

  assert.deepEqual(buildNativePetStateHint({ state: "not-a-state" }), { state: "idle" });
  assert.deepEqual(buildNativePetStateHint({ state: "resting", mood: "bogus" }), {
    state: "resting",
    mood: "neutral",
  });
  assert.deepEqual(buildNativePetStateHint({ state: "happy", mood: "生气" }).mood, "angry");
  assert.deepEqual(buildNativePetStateHint({ state: "happy", ttlMs: -10, frameHints: [] }), {
    state: "happy",
  });
  assert.equal(buildNativePetStateHint({ state: "happy", ttlMs: 999_999 }).ttlMs, 60_000);
  assert.equal(buildNativePetStateHint({ state: "happy", mood: null }).mood, undefined);

  const nine = Array.from({ length: 9 }, (_, index) => `assets/pets/chars/xiaobai/happy/p${index}.gif`);
  const filtered = normalizeNativeFrameHints(nine);
  assert.equal(filtered.length, NATIVE_FRAME_HINT_LIMIT);
  assert.equal(filtered.length, 8);
  assert.deepEqual(normalizeNativeFrameHints(null), []);
  assert.deepEqual(normalizeNativeFrameHints([42, "", "  ", "assets/pets/" + "a".repeat(300)]), []);
});

const FIXTURES = [
  // happy
  { name: "搞笑合集", expected: "happy", text: "搞笑合集：哈哈哈哈笑到停不下来" },
  { name: "萌宠日常", expected: "happy", text: "萌宠日常：小猫和小狗太可爱了" },
  { name: "美食探店", expected: "happy", text: "美食探店：这家火锅真的太好吃了", tags: ["美食", "探店"] },
  { name: "完成挑战恭喜", expected: "happy", text: "恭喜你完成挑战，太棒啦！" },
  { name: "甜品蛋糕", expected: "happy", text: "第一次做蛋糕，甜品出锅了" },
  { name: "可爱猫咪", expected: "happy", text: "可爱猫咪日常，心都化了" },
  { name: "英文搞笑猫", expected: "happy", text: "Funny cat compilation that will make you laugh" },

  // playful
  { name: "新游戏实况", expected: "playful", text: "新游戏实况：通关攻略第一集" },
  { name: "篮球比赛", expected: "playful", text: "周末篮球比赛集锦，太精彩了" },
  { name: "健身运动", expected: "playful", text: "健身运动打卡第 30 天" },
  { name: "整活滑板", expected: "playful", text: "整活挑战：用滑板过减速带" },
  { name: "跑酷第一视角", expected: "playful", text: "跑酷高手第一视角，全程高能" },
  { name: "英文 gameplay", expected: "playful", text: "Gameplay walkthrough: speedrun world record" },
  { name: "开黑整活", expected: "playful", text: "和朋友开黑打游戏，欢乐整活局" },

  // calm
  { name: "Python 教程", expected: "calm", text: "Python 编程教程：从入门到实战" },
  { name: "航拍风景", expected: "calm", text: "航拍风景：大自然的四季变化" },
  { name: "科普知识", expected: "calm", text: "科普知识讲解：黑洞是怎么形成的" },
  { name: "学习干货", expected: "calm", text: "学习干货：时间管理入门方法" },
  { name: "轻音乐助眠", expected: "calm", text: "轻音乐助眠，白噪音放松" },
  { name: "晚安好困", expected: "calm", text: "晚安，今天真的好困，早点睡" },
  { name: "英文自然纪录片", expected: "calm", text: "Relaxing nature documentary with calm piano music" },
  { name: "数码测评", expected: "calm", text: "数码测评：这款相机值得买吗" },

  // comfort
  { name: "陪着我", expected: "comfort", text: "谢谢你一直陪着我，有你在真好" },
  { name: "别难过陪你", expected: "comfort", text: "别难过，我在这儿陪着你" },
  { name: "治愈暖心", expected: "comfort", text: "治愈系暖心短片：抱抱辛苦一天的自己" },
  { name: "抱抱加油", expected: "comfort", text: "累了就抱抱自己，明天也要加油哦" },
  { name: "陪你聊聊", expected: "comfort", text: "情绪低落的时候，听我陪你聊聊" },
  { name: "英文 it's okay", expected: "comfort", text: "It's okay, I'm here for you, don't cry" },
  { name: "陪伴治愈", expected: "comfort", text: "陪伴是最长情的告白，温柔又治愈" },
  { name: "别生气没事", expected: "comfort", text: "别生气，真的没事的" },

  // sad
  { name: "离别哭了", expected: "sad", text: "离别的那一刻，还是没忍住哭了" },
  { name: "催泪遗憾", expected: "sad", text: "催泪短片：遗憾和失去，让人泪目" },
  { name: "离开回忆", expected: "sad", text: "他离开了，只留下回忆和遗憾" },
  { name: "心碎分手", expected: "sad", text: "心碎瞬间：多年感情最后还是要分手" },
  { name: "英文 sad story", expected: "sad", text: "Sad story about saying goodbye to a dear friend" },
  { name: "落榜难受", expected: "sad", text: "考研落榜后，他一个人坐在操场很难受" },
  { name: "破防失去", expected: "sad", text: "破防了，原来这就是失去的滋味" },

  // scared
  { name: "午夜恐怖片", expected: "scared", text: "午夜恐怖片解说：全程高能预警" },
  { name: "惊悚悬疑", expected: "scared", text: "这部惊悚悬疑片太吓人了" },
  { name: "冲突争吵", expected: "scared", text: "两家人爆发激烈冲突，当街争吵" },
  { name: "鬼故事", expected: "scared", text: "深夜鬼故事：废弃医院里的诡异脚步声" },
  { name: "英文 horror", expected: "scared", text: "Scary horror movie scene gave me a nightmare" },
  { name: "过山车尖叫", expected: "scared", text: "第一次坐过山车，吓得一直尖叫" },
  { name: "家长吵架", expected: "scared", text: "家长吵架对孩子的影响有多大" },

  // angry
  { name: "吐槽离谱", expected: "angry", text: "吐槽一下这家店的服务，真的太离谱了" },
  { name: "不公平维权", expected: "angry", text: "这也太不公平了！必须维权" },
  { name: "避雷霸王条款", expected: "angry", text: "避雷！这家店霸王条款坑人，千万别去" },
  { name: "曝光黑幕", expected: "angry", text: "曝光黑幕：直播间套路割韭菜全过程" },
  { name: "气死了奇葩", expected: "angry", text: "气死了，怎么会有这么奇葩的客服" },
  { name: "英文 scam", expected: "angry", text: "This is an outrageous scam and an unfair deal" },
  { name: "差评抱怨", expected: "angry", text: "买家差评抱怨产品质量太差，商家拒绝退款" },

  // neutral
  { name: "空文本", expected: "neutral", text: "" },
  { name: "空白", expected: "neutral", text: "   " },
  { name: "乱码", expected: "neutral", text: "asdkjhasd 12345 qwerty" },
  { name: "日常开会", expected: "neutral", text: "今天下午三点开会，记得准时参加" },
  { name: "年度总结", expected: "neutral", text: "2026 年度工作总结报告" },
  { name: "英文会议", expected: "neutral", text: "The meeting is scheduled for 3 PM in room 204" },
  { name: "更新日志", expected: "neutral", text: "版本更新日志：修复了若干已知问题" },
  { name: "天气预报", expected: "neutral", text: "今天天气多云转晴，气温 18 到 25 度" },
];

test("T-62 inferPetMood：≥30 条定向 fixture，准确率 ≥85%", () => {
  const failures = [];
  for (const fixture of FIXTURES) {
    const decision = inferPetMood({
      source: "video",
      text: fixture.text,
      tags: fixture.tags,
      category: fixture.category,
    });
    if (decision.mood !== fixture.expected) {
      failures.push(`${fixture.name}: 期望 ${fixture.expected}，实际 ${decision.mood} (${decision.reason})`);
    }
  }
  const accuracy = (FIXTURES.length - failures.length) / FIXTURES.length;
  assert.ok(FIXTURES.length >= 30, `fixture 数 ${FIXTURES.length} 必须 ≥30`);
  assert.ok(accuracy >= 0.85, `准确率 ${(accuracy * 100).toFixed(1)}% < 85%\n${failures.join("\n")}`);
  assert.deepEqual(failures, [], `存在错分 fixture：\n${failures.join("\n")}`);
  for (const mood of PET_MOODS) {
    assert.ok(FIXTURES.filter((item) => item.expected === mood).length >= 6, `${mood} fixture 不足 6 条`);
  }
});

test("T-62 inferPetMood：确定性、无信号/低置信/低领先度一律 neutral", () => {
  const signal = { source: "video", title: "治愈系萌宠日常", tags: ["萌宠", "日常"] };
  const first = inferPetMood(signal);
  for (let run = 0; run < 20; run += 1) {
    assert.deepEqual(inferPetMood({ ...signal }), first);
  }
  assert.equal(first.mood, "neutral", "治愈(comfort) 与 萌宠(happy) 势均力敌时宁可不标注");
  assert.equal(first.reason, "low-margin");

  assert.deepEqual(inferPetMood({ source: "video", text: "" }), {
    mood: "neutral",
    confidence: 0,
    reason: "no-signal",
    matched: [],
  });
  assert.equal(inferPetMood({ source: "video", text: "实拍画面", category: "game" }).mood, "neutral");
  assert.equal(inferPetMood({ source: "video", text: "实拍画面", category: "game" }).reason, "no-signal");

  const conflict = inferPetMood({ source: "video", title: "搞笑又恐怖的视频" });
  assert.equal(conflict.mood, "neutral");
  assert.equal(conflict.reason, "low-margin");

  const categoryOnly = inferPetMood({ source: "video", text: "游戏 美食" });
  assert.equal(categoryOnly.mood, "neutral");
  assert.equal(categoryOnly.reason, "low-margin");
});

test("T-62 inferPetMood：字段权重 / 类别先验 / 互动强度 / 负向口碑", () => {
  // 首个标签 0.8 可单独命中；次要标签 0.3 不足阈值。
  assert.equal(inferPetMood({ source: "video", text: "今日记录", tags: ["游戏"] }).mood, "playful");
  assert.equal(inferPetMood({ source: "video", text: "今日记录", tags: ["日常", "游戏"] }).mood, "neutral");
  // 简介 0.5 单独一个强词 0.5 < 0.6，不足；两个强词 0.9 可以。
  assert.equal(inferPetMood({ source: "video", text: "今日记录", description: "玩了个游戏" }).mood, "neutral");
  const desc = inferPetMood({ source: "video", text: "今日记录", description: "游戏挑战全程高能" });
  assert.equal(desc.mood, "playful");

  const plain = inferPetMood({ source: "video", title: "搞笑合集" });
  const withCategory = inferPetMood({ source: "video", title: "搞笑合集", category: "comedy" });
  assert.equal(withCategory.mood, "happy");
  assert.ok(withCategory.confidence > plain.confidence, "类别先验应提高已命中情绪的置信度");
  assert.ok(withCategory.matched.includes("category:comedy"));

  const lowEngagement = inferPetMood({ source: "video", title: "萌宠日常", engagement: 0.2 });
  const highEngagement = inferPetMood({ source: "video", title: "萌宠日常", engagement: 0.95 });
  assert.equal(lowEngagement.mood, "happy");
  assert.equal(highEngagement.mood, "happy");
  assert.ok(highEngagement.confidence >= lowEngagement.confidence);
  assert.match(highEngagement.reason, /engagement:/);
  // 无命中时高互动也不能凭空造情绪。
  assert.equal(inferPetMood({ source: "video", title: "今天下午三点开会", engagement: 0.99 }).mood, "neutral");

  const blocked = inferPetMood({ source: "video", title: "爆笑搞笑合集", interests: ["blocked"] });
  assert.equal(blocked.mood, "neutral");
  assert.equal(blocked.reason, "negative-interest:blocked");
  assert.deepEqual(blocked.matched, []);
  const muted = inferPetMood({ source: "video", title: "爆笑搞笑合集", interests: ["不感兴趣"] });
  assert.equal(muted.mood, "neutral");

  // 单 mood 最多累计 2 个最强命中词，置信度仍被 clamp 在 1。
  const stacked = inferPetMood({ source: "video", title: "搞笑 爆笑 笑死 沙雕 哈哈哈 可爱 萌宠" });
  assert.equal(stacked.mood, "happy");
  assert.ok(stacked.confidence <= 1 && stacked.confidence >= 0.99);
  assert.equal(stacked.matched.length, 2);
});

test("T-62 inferPetMood：否定词保护与聊天/S2 验收语料", () => {
  const comfort = inferPetMood({ source: "chat", text: "别难过，我在这儿陪着你" });
  assert.equal(comfort.mood, "comfort");
  assert.deepEqual(comfort.matched.includes("别难过"), true);
  // 「不要太难过」里的否定修饰不应命中 sad，整句是安慰。
  assert.equal(inferPetMood({ source: "chat", text: "不要太难过，都会过去的" }).mood, "comfort");
  assert.equal(inferPetMood({ source: "chat", text: "别伤心，我在呢" }).mood, "comfort");

  const notSad = inferPetMood({ source: "video", text: "not sad at all, just a normal vlog" });
  assert.equal(notSad.mood, "neutral", "英文否定句不应误判 sad");

  const calm = inferPetMood({ source: "chat", text: "晚安，今天好困" });
  assert.equal(calm.mood, "calm");

  assert.equal(inferPetMood({ source: "chat", text: "哈哈太好了" }).mood, "happy");
  assert.equal(inferPetMood({ source: "chat", text: "终于完成了" }).mood, "happy");
  assert.equal(inferPetMood({ source: "chat", text: "今天下午三点开会" }).mood, "neutral");
  const neutralChat = inferPetMood({ source: "chat", text: "今天的会议记录已经发你了" });
  assert.equal(neutralChat.mood, "neutral");
  assert.notEqual(neutralChat.mood, "sad");
  assert.notEqual(neutralChat.mood, "angry");
});

test("T-62 pickStateForMood：默认选择 / 无帧降级 / vitals 乘子 / recent 同族换", () => {
  assert.equal(pickStateForMood("happy"), "happy");
  assert.equal(pickStateForMood("playful"), "play");
  assert.equal(pickStateForMood("calm"), "relax");
  assert.equal(pickStateForMood("comfort"), "pet");
  assert.equal(pickStateForMood("sad"), "relax");
  assert.equal(pickStateForMood("scared"), "scared");
  assert.equal(pickStateForMood("angry"), "angry");
  assert.equal(pickStateForMood("neutral"), "idle");
  assert.equal(pickStateForMood("bogus"), "idle");
  assert.equal(pickStateForMood("neutral", { vitalsWeights: { idle: 0.01 } }), "idle");

  // 逐级降级：主 state 无帧 → 次选 → … → 全部无帧 → 默认 idle。
  assert.equal(pickStateForMood("happy", { hasFrames: (state) => state !== "happy" }), "celebrate");
  assert.equal(
    pickStateForMood("happy", { hasFrames: (state) => state !== "happy" && state !== "celebrate" }),
    "love",
  );
  assert.equal(
    pickStateForMood("happy", {
      hasFrames: (state) => state !== "happy" && state !== "celebrate" && state !== "love",
    }),
    "play",
  );
  assert.equal(pickStateForMood("happy", { hasFrames: () => false }), "idle");
  assert.equal(pickStateForMood("angry", { hasFrames: (state) => state !== "angry" }), "scared");
  assert.equal(pickStateForMood("angry", { hasFrames: (state) => state !== "angry" && state !== "scared" }), "idle");

  // vitals 乘子：内容情绪仍是主因，但低权重主候选可以被同族次选反超。
  assert.equal(
    pickStateForMood("happy", { vitalsWeights: { happy: 0.1, celebrate: 2 } }),
    "celebrate",
  );
  // min(2, vitalsWeight) 上限：celebrate 5 被截到 2 → 0.5×2=1.0，与 happy 1.0×1=1.0 打平按表序取 happy。
  assert.equal(
    pickStateForMood("happy", { vitalsWeights: { happy: 1, celebrate: 5 } }),
    "happy",
  );
  // 四个 vitals 指标走 weightsForVitals：低能量低心情时仍留在 happy 同族（love），不跳出情绪词表。
  const lowVitalsState = pickStateForMood("happy", {
    vitals: { energy: 20, mood: 20, bond: 50, focus: 0 },
  });
  assert.ok(EMOTION_STATE_WEIGHTS.happy.some((entry) => entry.state === lowVitalsState));
  assert.equal(lowVitalsState, "love");

  // recent：同族轮换，最近 3 个不选；全都在 recent 时保留候选避免无谓 fallback。
  assert.equal(
    pickStateForMood("happy", { recentStates: ["happy"] }),
    "celebrate",
  );
  assert.equal(
    pickStateForMood("happy", { recentStates: ["happy", "celebrate", "love"] }),
    "play",
  );
  assert.equal(
    pickStateForMood("happy", { recentStates: ["happy", "celebrate", "love", "play"] }),
    "happy",
  );
  // recent 与无帧叠加时只从有帧的新鲜候选中选。
  assert.equal(
    pickStateForMood("happy", {
      recentStates: ["happy"],
      hasFrames: (state) => state !== "celebrate",
    }),
    "love",
  );

  // preferredState 仅当属于该情绪候选表且有帧时生效。
  assert.equal(pickStateForMood("calm", { preferredState: "peek" }), "peek");
  assert.equal(
    pickStateForMood("calm", { preferredState: "peek", hasFrames: (state) => state !== "peek" }),
    "relax",
  );
  assert.equal(pickStateForMood("calm", { preferredState: "angry" }), "relax");
});

test("T-62 活动类别映射：video/未知 neutral，其余走同一 mood→state", () => {
  assert.equal(activityKindToMood("code"), "calm");
  assert.equal(activityKindToMood("document"), "calm");
  assert.equal(activityKindToMood("meeting"), "calm");
  assert.equal(activityKindToMood("browser"), "calm");
  assert.equal(activityKindToMood("chat"), "happy");
  assert.equal(activityKindToMood("design"), "playful");
  assert.equal(activityKindToMood("game"), "playful");
  assert.equal(activityKindToMood("video"), "neutral");
  assert.equal(activityKindToMood("unknown-kind"), "neutral");
  assert.equal(activityKindToMood(""), "neutral");
  assert.deepEqual(Object.keys(ACTIVITY_KIND_MOODS).sort(), [
    "browser",
    "chat",
    "code",
    "design",
    "document",
    "game",
    "meeting",
    "video",
  ]);

  assert.equal(activityKindToState("code"), "relax");
  assert.equal(activityKindToState("game"), "play");
  assert.equal(activityKindToState("design"), "play");
  assert.equal(activityKindToState("chat"), "happy");
  assert.equal(activityKindToState("video"), null);
  assert.equal(activityKindToState("unknown-kind"), null);
  assert.equal(activityKindToState("code", { hasFrames: () => false }), null);
});

test("T-62 S2：inferPetEmotion 薄封装兼容旧断言与新场景语料", () => {
  // 旧断言原样保留
  assert.equal(inferPetEmotion("这次完成得太棒啦", "code"), "celebrate");
  assert.equal(inferPetEmotion("我在这儿陪你", "other"), "comfort");
  // 新场景语料
  assert.equal(inferPetEmotion("哈哈，太好了", "other"), "celebrate");
  assert.equal(inferPetEmotion("终于完成了", "code"), "celebrate");
  assert.equal(inferPetEmotion("晚安，早点睡", "chat"), "sleepy");
  assert.equal(inferPetEmotion("今天真的好困", "chat"), "sleepy");
  assert.equal(inferPetEmotion("别难过，我在呢", "chat"), "comfort");
  assert.equal(inferPetEmotion("今天下午三点开会", "meeting"), "listen");
  assert.equal(inferPetEmotion("今天下午三点开会", "other"), "comfort");
  const neutralEmotion = inferPetEmotion("今天的会议记录已经发你了", "other");
  assert.notEqual(neutralEmotion, "curious");
  assert.ok(["comfort", "listen", "happy"].includes(neutralEmotion));

  // parsePetReply 旧行为未受影响
  const parsed = parsePetReply("抱抱你～[情绪:陪伴][互动:安慰]");
  assert.equal(parsed.text, "抱抱你～");
  assert.equal(parsed.emotion, "comfort");
  assert.equal(parsed.interaction, "comfort");
});

test("T-62 S2：moodToPetEmotion 与 interactionForMood 保持旧动画兼容", () => {
  assert.equal(moodToPetEmotion("happy"), "celebrate");
  assert.equal(moodToPetEmotion("playful"), "surprised");
  assert.equal(moodToPetEmotion("calm", { kind: "chat" }), "sleepy");
  assert.equal(moodToPetEmotion("calm", { kind: "code" }), "listen");
  assert.equal(moodToPetEmotion("comfort"), "comfort");
  assert.equal(moodToPetEmotion("sad"), "comfort");
  assert.equal(moodToPetEmotion("scared"), "surprised");
  assert.equal(moodToPetEmotion("angry"), "surprised");
  assert.equal(moodToPetEmotion("neutral", { kind: "meeting" }), "listen");
  assert.equal(moodToPetEmotion("neutral", { kind: "game" }), "happy");
  assert.equal(moodToPetEmotion("neutral", { kind: "other" }), "comfort");

  assert.equal(moodToPetEmotion("calm", { scene: "notification" }), "curious");
  assert.equal(moodToPetEmotion("comfort", { scene: "notification" }), "comfort");
  assert.equal(moodToPetEmotion("happy", { scene: "todo-start" }), "encourage");
  assert.equal(moodToPetEmotion("calm", { scene: "todo-reminder" }), "listen");
  assert.equal(moodToPetEmotion("happy", { scene: "todo-complete" }), "celebrate");

  assert.deepEqual(interactionForMood("comfort", { scene: "todo-start" }), {
    kind: "comfort",
    emotion: "encourage",
  });
  assert.deepEqual(interactionForMood("calm", { scene: "todo-reminder" }), {
    kind: "comfort",
    emotion: "listen",
  });
  assert.deepEqual(interactionForMood("happy", { scene: "todo-complete" }), {
    kind: "celebrate",
    emotion: "celebrate",
  });
  assert.deepEqual(interactionForMood("calm", { scene: "notification" }), {
    kind: "duo-wave",
    emotion: "curious",
  });
  assert.deepEqual(interactionForMood("happy"), { kind: "celebrate", emotion: "celebrate" });
});

test("T-62 S2：resolveSceneMood 场景验收（待办/通知/聊天/活动）", () => {
  const todoStart = resolveSceneMood({ scene: "todo-start" });
  assert.equal(todoStart.mood, "comfort");
  assert.equal(todoStart.emotion, "encourage");
  assert.equal(todoStart.state, "pet");
  assert.notEqual(todoStart.mood, "angry");
  const todoStartNoPet = resolveSceneMood({ scene: "todo-start", hasFrames: (state) => state !== "pet" });
  assert.equal(todoStartNoPet.state, "love", "无 pet 帧时按权重降级到同族 love");

  const reminder = resolveSceneMood({ scene: "todo-reminder" });
  assert.equal(reminder.mood, "calm");
  assert.equal(reminder.emotion, "listen");
  assert.equal(reminder.state, "relax");

  const complete = resolveSceneMood({ scene: "todo-complete" });
  assert.equal(complete.mood, "happy");
  assert.equal(complete.emotion, "celebrate");
  assert.equal(complete.state, "happy");

  const notice = resolveSceneMood({ scene: "notification", title: "微信", text: "新消息" });
  assert.equal(notice.mood, "calm");
  assert.equal(notice.emotion, "curious");
  assert.equal(notice.state, "peek");
  assert.equal(notice.stateFallback, false);
  const noticeNoPeek = resolveSceneMood({
    scene: "notification",
    title: "QQ",
    text: "新消息",
    hasFrames: (state) => state !== "peek",
  });
  assert.equal(noticeNoPeek.state, "relax");

  const urgent = resolveSceneMood({ scene: "notification", title: "银行", text: "您的验证码是 123456" });
  assert.equal(urgent.mood, "comfort");
  assert.equal(urgent.emotion, "comfort");
  assert.deepEqual(urgent.matched, ["验证码"]);
  const failedNotice = resolveSceneMood({ scene: "notification", title: "构建失败", text: "流水线异常" });
  assert.equal(failedNotice.mood, "comfort");
  assert.notEqual(failedNotice.mood, "scared");

  // 聊天：无情绪词 → neutral → idle，不误判 sad/angry。
  const chatNeutral = resolveSceneMood({ scene: "chat", text: "今天的会议记录已经发你了", category: "other" });
  assert.equal(chatNeutral.mood, "neutral");
  assert.equal(chatNeutral.state, "idle");
  assert.equal(chatNeutral.stateFallback, true);
  assert.equal(chatNeutral.emotion, "comfort");
  assert.notEqual(chatNeutral.emotion, "surprised");
  const chatMeeting = resolveSceneMood({ scene: "chat", text: "今天的会议记录已经发你了", category: "meeting" });
  assert.equal(chatMeeting.mood, "neutral");
  assert.equal(chatMeeting.emotion, "listen");

  const chatHappy = resolveSceneMood({ scene: "chat", text: "哈哈，终于完成了" });
  assert.equal(chatHappy.mood, "happy");
  assert.equal(chatHappy.emotion, "celebrate");
  assert.equal(chatHappy.state, "happy");
  const chatCalm = resolveSceneMood({ scene: "chat", text: "晚安，好困" });
  assert.equal(chatCalm.mood, "calm");
  assert.equal(chatCalm.emotion, "sleepy");
  assert.equal(chatCalm.state, "relax");
  const chatComfort = resolveSceneMood({ scene: "chat", text: "别难过，我在呢" });
  assert.equal(chatComfort.mood, "comfort");
  assert.equal(chatComfort.emotion, "comfort");
  assert.equal(chatComfort.state, "pet");

  // 模型返回的 [情绪:...] 标签优先于文本推断。
  const tagged = resolveSceneMood({ scene: "chat", text: "今天天气不错", emotion: "curious" });
  assert.equal(tagged.mood, "calm");
  assert.equal(tagged.emotion, "curious");
  assert.equal(tagged.reason, "model-emotion:curious");

  // 活动：game → playful；video/未知 → neutral/idle 不覆盖；文本台词只影响互动情绪。
  const game = resolveSceneMood({
    scene: "activity",
    category: "game",
    text: "赢了记得摸摸我庆祝一下",
  });
  assert.equal(game.mood, "playful");
  assert.equal(game.state, "play");
  assert.equal(game.emotion, "celebrate");
  const code = resolveSceneMood({
    scene: "activity",
    category: "code",
    text: "敲代码辛苦啦，记得喝口水休息一下",
  });
  assert.equal(code.mood, "calm");
  assert.equal(code.state, "relax");
  assert.notEqual(code.emotion, "celebrate");
  const video = resolveSceneMood({ scene: "activity", category: "video", text: "好开心好搞笑" });
  assert.equal(video.mood, "neutral");
  assert.equal(video.state, "idle");
  assert.equal(video.stateFallback, true);
  const unknown = resolveSceneMood({ scene: "activity", category: "something-else", text: "好开心" });
  assert.equal(unknown.mood, "neutral");
});

test("T-62 安全红线：情绪内核无外部调用，视频评论继续强制 Strict", () => {
  const source = ["src/petEmotion.ts", "src/petEmotionCore.ts", "src/petEmotionInference.ts"]
    .map((file) => read(file))
    .join("\n");
  assert.doesNotMatch(source, /@tauri-apps|from\s+["']react["']|child_process|\bfetch\s*\(|\bWebSocket\b|\beval\s*\(/);
  assert.doesNotMatch(source, /\binvoke\s*\(/);

  const chatRs = read("src-tauri/src/doubao_chat.rs");
  assert.match(chatRs, /P1-3：公网视频评论永不继承聊天页的只读\/读写档/);
  const start = chatRs.indexOf("pub(crate) async fn generate_video_comment");
  const end = chatRs.indexOf("pub async fn doubao_models", start);
  assert.ok(start > 0 && end > start);
  const videoCommentFn = chatRs.slice(start, end);
  assert.match(
    videoCommentFn,
    /Some\("video-comment"\),\s*model\.as_deref\(\),\s*effort\.as_deref\(\),\s*Some\("video-comment"\),\s*true,\s*\)/,
    "generate_video_comment 必须继续传 source=video-comment 且 force_strict=true",
  );
  assert.match(chatRs, /force_strict \|\| source != Some\("chat"\)/);
});

test("T-62 S2 接入：App / petInteractions 统一走情绪内核，ACTIVITY_MOODS 仅保留兼容导出", () => {
  const app = read("src/App.tsx");
  assert.match(app, /startSceneInteraction\("todo-start"\)/);
  assert.match(app, /startSceneInteraction\("todo-reminder"\)/);
  assert.match(app, /startSceneInteraction\("todo-complete"\)/);
  assert.match(app, /startSceneInteraction\("notification"/);
  assert.match(app, /performSceneInteraction\(startPetInteraction, "activity"/);
  assert.match(app, /scene: "chat"/);
  assert.doesNotMatch(app, /inferPetEmotion\(/, "App 不应再直接调旧正则推断");
  assert.doesNotMatch(app, /ACTIVITY_MOODS\[/, "Activity 状态不应再直接查旧表");
  assert.doesNotMatch(app, /startPetInteraction\("duo-wave", "curious"\)/, "通知不应再写死随机/固定互动");

  const interactions = read("src/petInteractions.ts");
  assert.match(
    interactions,
    /export function inferPetEmotion\(text: string, kind: string\): PetEmotion \{\s*return resolveSceneMood\(\{ scene: "chat", text, category: kind \}\)\.emotion;/,
  );
  assert.match(interactions, /export function interactionForMood\(/);
  assert.match(interactions, /export function performSceneInteraction\(/);
  assert.match(interactions, /interactionForMood\(decision\.mood,/);

  const assistantSupport = read("src/assistantSupport.ts");
  assert.match(assistantSupport, /export const ACTIVITY_MOODS/);
});