// 双狗同框（`shared`）素材的情绪标签（T-18）。
//
// 目标：同框帧必须按「两只狗当下的共同情绪」取用，不能在小鸡毛哭的画面里
// 混进小白发射爱心这种跨情绪帧。标签由 2026-12-01 逐帧抽检（每个 GIF 取
// 首帧 / 中段 / 末段，生成 contact sheet 人工判定）得到，按动作给默认值，
// 只对少数和目录语义不一致的帧写覆盖。
//
// 情绪口径（一只帧可以属于多个相邻情绪，但不能跨正负）：
//   sad     难过 / 受伤 / 委屈（允许另一只在旁边照顾）
//   scared  害怕 / 发抖
//   comfort 安慰 / 抱抱 / 摸头 / 擦头 / 喂药等照顾动作（画面不出现爱心）
//   happy   开心 / 庆祝 / 爱心 / 比心 / 欢呼
//   playful 玩闹 / 追逐 / 打闹 / 骑车 / 躲猫猫
//   calm    安静待着 / 趴着 / 睡觉 / 看烟花
//
// 约定：
// - `[]` 表示「跨情绪或无法判定」，任何场景都不会选中（见 DUO_UNCLASSIFIED_FRAMES）；
// - 带爱心的帧只归 happy，避免「安慰 / 难过 / 安静」场景轮播到偏欢快的画面；
// - 同一帧不得同时跨正负（happy / playful 不能与 sad / scared 共存，测试会守）。

export const DUO_EMOTIONS = ["sad", "scared", "comfort", "happy", "playful", "calm"] as const;

export type DuoEmotion = (typeof DUO_EMOTIONS)[number];

export const DUO_EMOTION_LABELS: Record<DuoEmotion, string> = {
  sad: "难过",
  scared: "害怕",
  comfort: "安慰",
  happy: "开心",
  playful: "玩闹",
  calm: "安静",
};

/** 动作目录的默认情绪；`idle` 混放最杂，要求逐张显式标注（默认空）。 */
const ACTION_DEFAULT_EMOTIONS: Record<string, readonly DuoEmotion[]> = {
  angry: [],
  deep: ["comfort", "calm"],
  eat: ["happy"],
  happy: ["happy"],
  hide: ["playful"],
  hop: ["happy", "playful"],
  idle: [],
  love: ["happy"],
  nervous: ["comfort"],
  pet: ["comfort"],
  pickup: ["comfort"],
  play: ["playful", "calm"],
  relax: ["calm"],
  ride: ["playful", "happy"],
  scared: ["scared"],
  sleep: ["calm"],
  spin: ["playful"],
  walk: ["playful"],
};

/** 与动作默认值不同、或 `idle` 里需要逐张判定的帧（key = `<动作>/<文件名>`）。 */
const FRAME_EMOTION_OVERRIDES: Record<string, readonly DuoEmotion[]> = {
  // idle：35 张混放，逐张标注。
  "idle/normal1.gif": ["happy"],
  "idle/normal2.gif": ["happy", "playful"],
  "idle/normal6.gif": ["comfort"],
  "idle/ok.gif": ["calm"],
  "idle/p2-5.gif": ["playful"],
  "idle/p23-8.gif": ["comfort"],
  "idle/p31-8.gif": ["comfort"],
  "idle/p32-5.gif": ["playful"],
  "idle/p7-7.gif": ["calm"],
  "idle/p7-8.gif": ["happy"],
  "idle/sp-supp-202301-1.gif": ["comfort"],
  "idle/会好的.gif": ["comfort", "sad"],
  "idle/吃药.gif": ["comfort", "sad"],
  "idle/吹风.gif": ["calm"],
  "idle/吹风_2.gif": ["calm", "comfort"],
  "idle/干杯.gif": ["happy"],
  "idle/好朋友.gif": ["comfort"],
  "idle/欢呼.gif": ["happy"],
  "idle/扯扯脸.gif": ["playful"],
  "idle/打你.gif": [],
  "idle/摸头.gif": ["comfort"],
  "idle/摸摸.gif": ["comfort"],
  "idle/摸摸_2.gif": ["comfort"],
  "idle/摸肚肚.gif": ["comfort"],
  "idle/理我.gif": ["comfort"],
  "idle/瞪你.gif": [],
  "idle/蹭蹭.gif": ["happy"],
  "idle/蹭蹭_2.gif": ["comfort"],
  "idle/郁闷_2.gif": ["sad", "comfort"],
  "idle/烟花.gif": ["happy"],
  "idle/飞机.gif": ["playful", "happy"],
  "idle/咬你.gif": ["comfort", "calm"],
  "idle/咬你_2.gif": ["playful"],
  "idle/咬咬.gif": ["playful"],
  "idle/拽你.gif": ["playful"],

  // happy 目录里夹着几张「受伤 / 陪伴 / 玩闹」画面，不能一律当开心。
  "happy/normal2.gif": ["happy", "playful"],
  "happy/normal6.gif": ["comfort", "playful"],
  "happy/p14-8.gif": ["sad"],
  "happy/p30-8.gif": ["comfort"],
  "happy/p31-6.gif": ["comfort"],
  "happy/sp-xinchun-6.gif": ["happy", "playful"],
  "happy/嘿嘿.gif": ["happy", "playful"],
  "happy/牵手.gif": ["comfort"],
  "happy/耶.gif": ["happy", "playful"],

  // hide 里 `别看_2` 有小鸡毛流泪、小白从背后捂住眼睛：按「害怕」单一标注，
  // 不再同时归 playful（玩闹是正向、害怕是负向，跨正负的帧任何场景都不该进）。
  "hide/别看_2.gif": ["scared"],

  // pet 里带爱心的帧只归 happy；抱抱 / 戳戳 / 揉脸保留 comfort。
  "pet/love2.gif": ["happy"],
  "pet/love3.gif": ["happy"],
  "pet/normal3.gif": ["happy"],
  "pet/p16-5.gif": ["happy"],
  "pet/p19-8.gif": ["playful"],
  "pet/p24-2.gif": ["happy"],
  "pet/p25-4.gif": ["happy"],
  "pet/p26-27-5.gif": ["happy", "playful"],
  "pet/p30-5.gif": ["happy"],
  "pet/p31-4.gif": ["happy"],
  "pet/sp-comic-1.gif": ["happy"],
  "pet/sp-comic-2.gif": ["playful"],
  "pet/sp-supp-202301-8.gif": ["comfort"],
  "pet/戳戳.gif": ["comfort", "playful"],
  "pet/戳戳_2.gif": ["comfort", "playful"],
  "pet/揉揉脸.gif": ["comfort", "playful"],
  "pet/贴贴_3.gif": ["comfort", "calm"],
  "pet/贴贴_4.gif": ["happy"],
  "pet/贴贴_6.gif": ["happy"],

  // pickup / relax / walk 里的动作语义和目录不完全一致。
  "pickup/拉耳朵.gif": ["playful"],
  "pickup/起飞.gif": ["playful", "happy"],
  "relax/kiss2.gif": ["comfort"],
  "relax/p33-8.gif": ["calm", "comfort"],
  "relax/sp-xinchun-8.gif": ["happy"],
  "relax/撑住.gif": ["comfort"],
  // 画面中段会飘出爱心：按「带爱心只归 happy」的约定，不再进 comfort / calm 池，
  // 否则安慰和安静待机都会被这张亲昵画面打断。
  "relax/趴趴_2.gif": ["happy"],
  "relax/躺躺.gif": ["comfort", "calm"],
  "walk/normal5.gif": ["playful", "happy"],
  "walk/啦啦啦.gif": ["playful", "happy"],
  "walk/一起走.gif": ["playful", "happy"],
};

/** 跨情绪 / 敌对 / 无法判定，任何场景都不取用。 */
export const DUO_UNCLASSIFIED_FRAMES = [
  "angry/p11-6.gif",
  "idle/打你.gif",
  "idle/瞪你.gif",
] as const;

/** 人工也只能给「倾向」、需要用户复核的帧（不阻塞使用，但列出来）。 */
export const DUO_REVIEW_FRAMES: ReadonlyArray<{ frame: string; note: string }> = [
  { frame: "angry/p11-6.gif", note: "小白拿锤子敲趴着的小鸡毛，敌对画面，已排除" },
  { frame: "idle/打你.gif", note: "小鸡毛打小白、小白带泪，已排除" },
  { frame: "idle/瞪你.gif", note: "两只对视，分不清是玩闹还是生气，已排除" },
  { frame: "happy/p14-8.gif", note: "小鸡毛趴地 X 眼、小白带光环，像受伤/复活梗，暂归难过" },
  { frame: "happy/normal6.gif", note: "小白背起小鸡毛，像安慰也像玩闹，暂归安慰+玩闹" },
  { frame: "hide/别看_2.gif", note: "小白从背后捂住小鸡毛眼睛、小鸡毛流泪，按害怕单一标注" },
  { frame: "relax/趴趴_2.gif", note: "小白摸趴着的小鸡毛，中段飘爱心；按约定只归开心" },
  { frame: "idle/咬咬.gif", note: "叼着小白甩动，玩闹和粗暴之间，暂归玩闹" },
  { frame: "idle/咬你_2.gif", note: "轻咬小白，玩闹和攻击之间，暂归玩闹" },
  { frame: "pet/sp-comic-2.gif", note: "把小鸡毛倒提起来，像玩闹也可能不适，暂归玩闹" },
  { frame: "idle/p32-5.gif", note: "首帧几乎空白、后段才出现小白跳上小鸡毛，画面意图不明显" },
  { frame: "idle/郁闷_2.gif", note: "小白趴在小鸡毛身上，小白像难过、小鸡毛像平静，暂归难过+安慰" },
  { frame: "idle/吃药.gif", note: "小白像生病、小鸡毛喂药，暂归难过+安慰" },
  { frame: "relax/kiss2.gif", note: "小鸡毛亲小白，可能算亲昵/开心，暂归安慰" },
];

function frameKey(action: string, fileName: string): string {
  return `${action}/${fileName}`;
}

/**
 * 某个同框帧的情绪标签。key 用解码后的文件名；未知帧返回 `[]`（不参与任何场景）。
 */
export function duoFrameEmotions(action: string, fileName: string): readonly DuoEmotion[] {
  const key = frameKey(action, fileName);
  if (Object.prototype.hasOwnProperty.call(FRAME_EMOTION_OVERRIDES, key)) {
    return FRAME_EMOTION_OVERRIDES[key] ?? [];
  }
  if (DUO_UNCLASSIFIED_FRAMES.includes(key as (typeof DUO_UNCLASSIFIED_FRAMES)[number])) {
    return [];
  }
  return ACTION_DEFAULT_EMOTIONS[action] ?? [];
}

/** 界面状态 → 同框情绪。`null` 表示该状态没有可靠的同情绪同框素材，直接回退单角色帧。 */
export const STATE_DUO_EMOTIONS: Record<string, DuoEmotion | null> = {
  idle: "calm",
  resting: "calm",
  listening: "calm",
  working: "calm",
  attention: "calm",
  pet: "comfort",
  eating: "happy",
  pickup: "comfort",
  scared: "scared",
  sleeping: "calm",
  celebrate: "happy",
  happy: "happy",
  relax: "calm",
  chin: "comfort",
  spin: "playful",
  play: "playful",
  hide: "playful",
  chase: "playful",
  peek: "playful",
  angry: null,
  cry: "sad",
  love: "happy",
  ride: "playful",
  bath: "calm",
  costume: "happy",
};

export function duoEmotionForState(state: string): DuoEmotion | null {
  return STATE_DUO_EMOTIONS[state] ?? null;
}
