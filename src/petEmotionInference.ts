// T-62 S1：桌宠统一情绪内核 · 确定性匹配与场景决策层（纯函数，零随机、零模型调用）。
// 从 petEmotion.ts 拆出以满足 900 行模块预算；对外统一入口仍是 petEmotion.ts 的 re-export。

import type { PetState } from "./petTypes.ts";
import {
  moodToPetEmotion,
  petEmotionToMood,
  pickStateDetail,
  type AnnotatablePetMood,
  type MoodVitals,
  type PetEmotion,
  type PetEmotionScene,
  type PetMood,
  type PickStateContext,
} from "./petEmotionCore.ts";

// ---------------------------------------------------------------------------
// 5. 确定性情绪匹配器（inferPetMood）
// ---------------------------------------------------------------------------

export type EmotionSource = "video" | "chat" | "todo" | "notification" | "activity" | "manual";

export type EmotionSignal = {
  source: EmotionSource;
  /** 标题 / 正文；与 title 同时出现时作为低权补充文本。 */
  text?: string;
  /** 视频标题（权重 1.0）；缺省时由 text 充当主文本。 */
  title?: string;
  /** 视频简介（权重 0.5）。 */
  description?: string;
  /** 视频标签：首个 0.8，其余 0.3。 */
  tags?: readonly string[];
  /** 视频分区 / 活动类别。 */
  category?: string;
  /** 用户口味 / 口碑标签；blocked/filtered 等强负向直接 neutral。 */
  interests?: readonly string[];
  /** 0..1 完播 / 点赞 / 收藏等互动强度。 */
  engagement?: number;
  at?: number;
};

export type EmotionDecision = {
  mood: PetMood;
  confidence: number;
  reason: string;
  matched: string[];
};

type MoodKeyword = { term: string; weight: number };

function keywords(entries: ReadonlyArray<readonly [string, number]>): readonly MoodKeyword[] {
  return entries.map(([term, weight]) => ({ term: term.toLowerCase(), weight }));
}

const STRONG = 1;
const MEDIUM = 0.8;

/** 关键词词典（中英混合；标题 / 主文本命中按强度权重计分）。 */
export const PET_MOOD_KEYWORDS: Readonly<Record<AnnotatablePetMood, readonly MoodKeyword[]>> = {
  happy: keywords([
    ["搞笑", STRONG], ["爆笑", STRONG], ["笑死", STRONG], ["沙雕", STRONG], ["鬼畜", STRONG],
    ["萌宠", STRONG], ["美食", STRONG], ["吃播", STRONG], ["探店", STRONG], ["太好吃", STRONG],
    ["好吃", STRONG], ["庆祝", STRONG], ["恭喜", STRONG], ["好耶", STRONG], ["哈哈", STRONG],
    ["哈哈哈", STRONG], ["快乐", STRONG], ["开心", STRONG], ["欢笑", STRONG], ["喜剧", STRONG],
    ["喜讯", STRONG], ["完成", STRONG], ["成功", STRONG], ["太棒", STRONG], ["真棒", STRONG],
    ["可爱", STRONG], ["萌化了", STRONG],
    ["funny", STRONG], ["comedy", STRONG], ["hilarious", STRONG], ["meme", STRONG], ["laugh", STRONG],
    ["cute", STRONG], ["puppy", STRONG], ["kitten", STRONG], ["food", STRONG], ["delicious", STRONG],
    ["mukbang", STRONG], ["celebration", STRONG], ["congrats", STRONG], ["congratulations", STRONG],
    ["happy", STRONG], ["joyful", STRONG], ["wholesome", STRONG], ["smile", STRONG],
    ["萌", MEDIUM], ["宠物", MEDIUM], ["猫咪", MEDIUM], ["猫猫", MEDIUM], ["小狗", MEDIUM],
    ["狗狗", MEDIUM], ["汪星人", MEDIUM], ["喵星人", MEDIUM], ["做饭", MEDIUM], ["烹饪", MEDIUM],
    ["甜品", MEDIUM], ["蛋糕", MEDIUM], ["奶茶", MEDIUM], ["零食", MEDIUM], ["烧烤", MEDIUM],
    ["火锅", MEDIUM], ["综艺", MEDIUM], ["娱乐", MEDIUM], ["欢乐", MEDIUM], ["高兴", MEDIUM],
    ["愉快", MEDIUM], ["惊喜", MEDIUM], ["食谱", MEDIUM], ["菜谱", MEDIUM],
    ["cooking", MEDIUM], ["recipe", MEDIUM], ["dessert", MEDIUM], ["snack", MEDIUM], ["pet", MEDIUM],
    ["cat", MEDIUM], ["dog", MEDIUM], ["pets", MEDIUM], ["cats", MEDIUM], ["dogs", MEDIUM],
    ["joy", MEDIUM], ["fun", MEDIUM], ["blessing", MEDIUM],
  ]),
  playful: keywords([
    ["游戏", STRONG], ["游戏实况", STRONG], ["实况", STRONG], ["通关", STRONG], ["开黑", STRONG],
    ["整活", STRONG], ["挑战", STRONG], ["运动", STRONG], ["健身", STRONG], ["球赛", STRONG],
    ["比赛", STRONG], ["跑酷", STRONG], ["滑板", STRONG], ["骑行", STRONG], ["篮球", STRONG],
    ["足球", STRONG], ["羽毛球", STRONG], ["乒乓球", STRONG], ["电竞", STRONG], ["竞技", STRONG],
    ["闯关", STRONG], ["桌游", STRONG], ["舞蹈", STRONG], ["街舞", STRONG], ["玩闹", STRONG],
    ["game", STRONG], ["gaming", STRONG], ["gameplay", STRONG], ["playthrough", STRONG],
    ["speedrun", STRONG], ["prank", STRONG], ["challenge", STRONG], ["sports", STRONG],
    ["workout", STRONG], ["fitness", STRONG], ["football", STRONG], ["basketball", STRONG],
    ["soccer", STRONG], ["skateboarding", STRONG], ["cycling", STRONG], ["dance", STRONG],
    ["playful", STRONG], ["parkour", STRONG],
    ["攻略", MEDIUM], ["对战", MEDIUM], ["手游", MEDIUM], ["单机", MEDIUM], ["赛车", MEDIUM],
    ["攀岩", MEDIUM], ["露营", MEDIUM], ["徒步", MEDIUM], ["游泳", MEDIUM], ["跳绳", MEDIUM],
    ["玩具", MEDIUM], ["玩法", MEDIUM], ["试玩", MEDIUM], ["开箱", MEDIUM], ["趣味", MEDIUM],
    ["互动", MEDIUM],
    ["walkthrough", MEDIUM], ["play", MEDIUM], ["trick", MEDIUM], ["adventure", MEDIUM],
  ]),
  calm: keywords([
    ["教程", STRONG], ["知识", STRONG], ["科普", STRONG], ["学习", STRONG], ["干货", STRONG],
    ["讲解", STRONG], ["风景", STRONG], ["航拍", STRONG], ["大自然", STRONG], ["白噪音", STRONG],
    ["asmr", STRONG], ["冥想", STRONG], ["助眠", STRONG], ["读书", STRONG], ["阅读", STRONG],
    ["纪录片", STRONG], ["音乐", STRONG], ["钢琴", STRONG], ["轻音乐", STRONG], ["编程", STRONG],
    ["代码", STRONG], ["考研", STRONG], ["笔记", STRONG], ["时间管理", STRONG], ["效率", STRONG],
    ["软件", STRONG], ["工具", STRONG], ["测评", STRONG], ["评测", STRONG], ["原理", STRONG],
    ["入门", STRONG], ["晚安", STRONG], ["困了", STRONG], ["好困", STRONG], ["睡觉", STRONG],
    ["休息", STRONG], ["累了", STRONG], ["好累", STRONG], ["失眠", STRONG],
    ["tutorial", STRONG], ["guide", STRONG], ["knowledge", STRONG], ["science", STRONG],
    ["tech", STRONG], ["technology", STRONG], ["documentary", STRONG], ["landscape", STRONG],
    ["nature", STRONG], ["relaxing", STRONG], ["meditation", STRONG], ["sleep", STRONG],
    ["music", STRONG], ["piano", STRONG], ["reading", STRONG], ["study", STRONG],
    ["lecture", STRONG], ["course", STRONG], ["programming", STRONG], ["coding", STRONG],
    ["review", STRONG], ["how to", STRONG], ["calm", STRONG], ["peaceful", STRONG],
    ["quiet", STRONG], ["good night", STRONG], ["sleepy", STRONG], ["tired", STRONG],
    ["lofi", STRONG], ["lo-fi", STRONG], ["instrumental", STRONG],
    ["教学", MEDIUM], ["课堂", MEDIUM], ["数码", MEDIUM], ["科技", MEDIUM], ["自然", MEDIUM],
    ["海浪", MEDIUM], ["雨声", MEDIUM], ["森林", MEDIUM], ["星空", MEDIUM], ["日落", MEDIUM],
    ["海边", MEDIUM], ["慢生活", MEDIUM], ["安静", MEDIUM], ["放松", MEDIUM], ["发呆", MEDIUM],
    ["专注", MEDIUM], ["思考", MEDIUM], ["复盘", MEDIUM], ["拆解", MEDIUM], ["分析", MEDIUM],
    ["方法论", MEDIUM], ["整理", MEDIUM], ["excel", MEDIUM], ["ppt", MEDIUM], ["相机", MEDIUM],
    ["风光", MEDIUM], ["夜空", MEDIUM], ["清晨", MEDIUM], ["雨景", MEDIUM], ["雪景", MEDIUM],
    ["街景", MEDIUM], ["城市漫步", MEDIUM], ["散步", MEDIUM], ["咖啡", MEDIUM], ["书单", MEDIUM],
    ["书评", MEDIUM], ["影评", MEDIUM], ["读书笔记", MEDIUM],
    ["learn", MEDIUM], ["explain", MEDIUM], ["analysis", MEDIUM], ["workspace", MEDIUM],
    ["productivity", MEDIUM], ["focus", MEDIUM], ["ambient", MEDIUM],
  ]),
  comfort: keywords([
    ["陪伴", STRONG], ["安慰", STRONG], ["治愈", STRONG], ["暖心", STRONG], ["温柔", STRONG],
    ["抱抱", STRONG], ["摸摸头", STRONG], ["别难过", STRONG], ["别哭", STRONG], ["别怕", STRONG],
    ["别担心", STRONG], ["不要哭", STRONG], ["别生气", STRONG], ["别着急", STRONG], ["别慌", STRONG],
    ["不要难过", STRONG], ["不要太难过", STRONG], ["别伤心", STRONG], ["都会过去", STRONG],
    ["都会好的", STRONG],
    ["没关系", STRONG], ["没事", STRONG], ["我在", STRONG], ["我在呢", STRONG], ["陪你", STRONG],
    ["陪着你", STRONG], ["陪着", STRONG], ["有你在", STRONG], ["鼓励", STRONG], ["加油", STRONG],
    ["辛苦啦", STRONG], ["辛苦了", STRONG], ["慢慢来", STRONG], ["会好的", STRONG], ["情感", STRONG],
    ["心事", STRONG],
    ["comfort", STRONG], ["comforting", STRONG], ["accompany", STRONG], ["companionship", STRONG],
    ["hug", STRONG], ["healing", STRONG], ["warm", STRONG], ["gentle", STRONG], ["don't cry", STRONG],
    ["dont cry", STRONG], ["it's okay", STRONG], ["its okay", STRONG], ["i'm here", STRONG],
    ["im here", STRONG], ["cheer up", STRONG], ["take care", STRONG], ["encourage", STRONG],
    ["support", STRONG], ["together", STRONG],
    ["陪伴感", MEDIUM], ["治愈系", MEDIUM], ["安抚", MEDIUM], ["倾听", MEDIUM], ["聊聊", MEDIUM],
    ["倾诉", MEDIUM], ["树洞", MEDIUM], ["情绪", MEDIUM], ["压力", MEDIUM], ["焦虑", MEDIUM],
    ["崩溃", MEDIUM], ["疲惫", MEDIUM], ["摸摸", MEDIUM], ["贴贴", MEDIUM], ["拍拍", MEDIUM],
    ["守候", MEDIUM], ["默默", MEDIUM], ["关心", MEDIUM], ["照顾", MEDIUM], ["想你", MEDIUM],
    ["爱你", MEDIUM], ["心疼", MEDIUM], ["理解", MEDIUM], ["包容", MEDIUM], ["谢谢", MEDIUM],
    ["感谢", MEDIUM], ["cuddle", MEDIUM], ["soothe", MEDIUM], ["reassure", MEDIUM],
    ["listen", MEDIUM], ["talk", MEDIUM], ["kind", MEDIUM], ["soft", MEDIUM], ["tender", MEDIUM],
    ["thank you", MEDIUM], ["thanks", MEDIUM],
  ]),
  sad: keywords([
    ["悲伤", STRONG], ["难过", STRONG], ["伤心", STRONG], ["哭了", STRONG], ["泪目", STRONG],
    ["感人", STRONG], ["催泪", STRONG], ["离别", STRONG], ["遗憾", STRONG], ["失去", STRONG],
    ["心碎", STRONG], ["孤独", STRONG], ["委屈", STRONG], ["破防", STRONG], ["泪崩", STRONG],
    ["悲剧", STRONG], ["抑郁", STRONG], ["不开心", STRONG], ["难受", STRONG], ["痛苦", STRONG],
    ["伤感", STRONG], ["失落", STRONG], ["心酸", STRONG], ["告别", STRONG], ["分手", STRONG],
    ["怀念", STRONG], ["可惜", STRONG], ["可怜", STRONG], ["绝望", STRONG], ["无助", STRONG],
    ["sad", STRONG], ["crying", STRONG], ["tears", STRONG], ["tearful", STRONG],
    ["heartbroken", STRONG], ["heartbreak", STRONG], ["tragedy", STRONG], ["tragic", STRONG],
    ["touching", STRONG], ["emotional", STRONG], ["goodbye", STRONG], ["farewell", STRONG],
    ["lonely", STRONG], ["regret", STRONG], ["depressed", STRONG], ["grief", STRONG],
    ["sorrow", STRONG], ["miss you", STRONG], ["devastated", STRONG], ["hopeless", STRONG],
    ["想哭", MEDIUM], ["眼眶", MEDIUM], ["哽咽", MEDIUM], ["回忆", MEDIUM], ["往事", MEDIUM],
    ["离开", MEDIUM], ["走了", MEDIUM], ["病逝", MEDIUM], ["去世", MEDIUM], ["悼念", MEDIUM],
    ["失业", MEDIUM], ["失恋", MEDIUM], ["落榜", MEDIUM], ["失败", MEDIUM], ["低落", MEDIUM],
    ["心累", MEDIUM], ["寒心", MEDIUM], ["心寒", MEDIUM], ["不舍", MEDIUM], ["想念", MEDIUM],
    ["cry", MEDIUM], ["lost", MEDIUM], ["loss", MEDIUM], ["miss", MEDIUM], ["alone", MEDIUM],
    ["hurt", MEDIUM], ["pain", MEDIUM], ["suffer", MEDIUM], ["melancholy", MEDIUM],
    ["upset", MEDIUM],
  ]),
  scared: keywords([
    ["恐怖", STRONG], ["惊悚", STRONG], ["害怕", STRONG], ["吓人", STRONG], ["恐惧", STRONG],
    ["鬼片", STRONG], ["灵异", STRONG], ["惊魂", STRONG], ["诡异", STRONG], ["闹鬼", STRONG],
    ["丧尸", STRONG], ["怪物", STRONG], ["灾难", STRONG], ["危险", STRONG], ["紧张", STRONG],
    ["高能预警", STRONG], ["细思极恐", STRONG], ["冲突", STRONG], ["吵架", STRONG], ["打架", STRONG],
    ["争执", STRONG], ["尖叫", STRONG], ["噩梦", STRONG], ["阴影", STRONG], ["吓死", STRONG],
    ["毛骨悚然", STRONG],
    ["horror", STRONG], ["scary", STRONG], ["terrifying", STRONG], ["terrified", STRONG],
    ["creepy", STRONG], ["ghost", STRONG], ["haunted", STRONG], ["nightmare", STRONG],
    ["panic", STRONG], ["danger", STRONG], ["dangerous", STRONG], ["conflict", STRONG],
    ["scream", STRONG], ["thriller", STRONG], ["eerie", STRONG], ["spooky", STRONG],
    ["frightening", STRONG], ["terrify", STRONG], ["scare", STRONG],
    ["悬疑", MEDIUM], ["惊险", MEDIUM], ["可怕", MEDIUM], ["惊恐", MEDIUM], ["冷汗", MEDIUM],
    ["发抖", MEDIUM], ["阴森", MEDIUM], ["恐怖片", MEDIUM], ["鬼故事", MEDIUM], ["危机", MEDIUM],
    ["威胁", MEDIUM], ["对峙", MEDIUM], ["争吵", MEDIUM], ["吵起来", MEDIUM], ["吓到", MEDIUM],
    ["吓得", MEDIUM], ["不安", MEDIUM], ["忐忑", MEDIUM], ["心惊", MEDIUM], ["心惊胆战", MEDIUM],
    ["命悬一线", MEDIUM],
    ["tense", MEDIUM], ["suspense", MEDIUM], ["suspenseful", MEDIUM], ["alarm", MEDIUM],
    ["afraid", MEDIUM], ["fear", MEDIUM], ["horrifying", MEDIUM], ["chilling", MEDIUM],
    ["dread", MEDIUM],
  ]),
  angry: keywords([
    ["生气", STRONG], ["愤怒", STRONG], ["气死了", STRONG], ["气炸", STRONG], ["恼火", STRONG],
    ["气愤", STRONG], ["吐槽", STRONG], ["不公", STRONG], ["不公平", STRONG], ["离谱", STRONG],
    ["黑幕", STRONG], ["骗局", STRONG], ["欺骗", STRONG], ["欺诈", STRONG], ["霸王条款", STRONG],
    ["踩雷", STRONG], ["避雷", STRONG], ["维权", STRONG], ["谴责", STRONG], ["曝光", STRONG],
    ["奇葩", STRONG], ["抗议", STRONG], ["抵制", STRONG], ["坑人", STRONG], ["黑心", STRONG],
    ["套路", STRONG], ["割韭菜", STRONG], ["差评", STRONG], ["无良", STRONG], ["太过分", STRONG],
    ["气人", STRONG], ["拒绝退款", STRONG], ["虚假宣传", STRONG], ["货不对板", STRONG],
    ["angry", STRONG], ["furious", STRONG], ["outrage", STRONG], ["outrageous", STRONG],
    ["outraged", STRONG], ["unfair", STRONG], ["scam", STRONG], ["scammed", STRONG],
    ["fraud", STRONG], ["rant", STRONG], ["boycott", STRONG], ["protest", STRONG],
    ["ridiculous", STRONG], ["infuriating", STRONG], ["greedy", STRONG], ["exploit", STRONG],
    ["exposed", STRONG], ["disgusting", STRONG], ["worst", STRONG],
    ["不满", MEDIUM], ["抱怨", MEDIUM], ["批评", MEDIUM], ["黑店", MEDIUM], ["过分", MEDIUM],
    ["无语", MEDIUM], ["恶心", MEDIUM], ["欺客", MEDIUM], ["宰客", MEDIUM], ["推诿", MEDIUM],
    ["annoying", MEDIUM], ["mad", MEDIUM], ["rage", MEDIUM], ["hate", MEDIUM],
    ["terrible", MEDIUM], ["bad service", MEDIUM], ["complaint", MEDIUM], ["ripoff", MEDIUM],
    ["cheated", MEDIUM],
  ]),
};

/** 分区 / 类别弱先验；仅在已有至少一个关键词命中时叠加，绝不单独造情绪。 */
export const PET_CATEGORY_PRIORS: Readonly<
  Record<string, Partial<Record<AnnotatablePetMood, number>>>
> = {
  game: { playful: 0.4 },
  游戏: { playful: 0.4 },
  单机游戏: { playful: 0.4 },
  手游: { playful: 0.4 },
  电竞: { playful: 0.4 },
  comedy: { happy: 0.5 },
  搞笑: { happy: 0.5 },
  funny: { happy: 0.5 },
  food: { happy: 0.5 },
  美食: { happy: 0.5 },
  pet: { happy: 0.3, comfort: 0.3 },
  萌宠: { happy: 0.3, comfort: 0.3 },
  动物: { happy: 0.3, comfort: 0.3 },
  animals: { happy: 0.3, comfort: 0.3 },
  knowledge: { calm: 0.3 },
  知识: { calm: 0.3 },
  科普: { calm: 0.3 },
  科技: { calm: 0.3 },
  tech: { calm: 0.3 },
  science: { calm: 0.3 },
  education: { calm: 0.3 },
  教育: { calm: 0.3 },
  教程: { calm: 0.3 },
  music: { calm: 0.2 },
  音乐: { calm: 0.2 },
  sports: { playful: 0.3 },
  体育: { playful: 0.3 },
  运动: { playful: 0.3 },
  // 前台活动 kind 与 inferPetMood 共用同一套类别先验。
  code: { calm: 0.3 },
  document: { calm: 0.3 },
  meeting: { calm: 0.3 },
  browser: { calm: 0.2 },
  design: { playful: 0.3 },
  chat: { happy: 0.2 },
  video: {},
  movie: {},
  影视解说: {},
};

const MOOD_PRIORITY: readonly AnnotatablePetMood[] = [
  "happy",
  "playful",
  "calm",
  "comfort",
  "scared",
  "sad",
  "angry",
];

const MIN_SCORE = 0.6;
const MIN_MARGIN = 0.2;
const MAX_HITS_PER_MOOD = 2;
const EPSILON = 1e-9;

const NEGATIVE_INTERESTS = new Set([
  "blocked",
  "filter",
  "filtered",
  "dislike",
  "mute",
  "muted",
  "屏蔽",
  "不感兴趣",
  "拉黑",
]);

const CN_NEGATION_BEFORE = /(?:不要|不用|别|不|没|勿|莫|非)[太很非常这么那么一点]*$/;
const EN_NEGATION_BEFORE = /(?:^|[^a-z])(?:not|no|never|dont|don't|doesn't|isn't|aren't|without)\s+$/i;
const ASCII_TERM = /^[\x20-\x7E]+$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNegated(lowerText: string, index: number): boolean {
  const beforeCn = lowerText.slice(Math.max(0, index - 4), index);
  if (CN_NEGATION_BEFORE.test(beforeCn)) return true;
  const beforeEn = lowerText.slice(Math.max(0, index - 20), index);
  return EN_NEGATION_BEFORE.test(beforeEn);
}

function findTermIndex(lowerText: string, term: string, from: number): number {
  if (ASCII_TERM.test(term)) {
    const pattern = new RegExp(
      `(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`,
      "gi",
    );
    pattern.lastIndex = from;
    const match = pattern.exec(lowerText);
    return match ? match.index : -1;
  }
  return lowerText.indexOf(term, from);
}

function hasNonNegatedTerm(lowerText: string, term: string): boolean {
  let from = 0;
  while (from <= lowerText.length) {
    const index = findTermIndex(lowerText, term, from);
    if (index < 0) return false;
    if (!isNegated(lowerText, index)) return true;
    from = index + Math.max(1, term.length);
  }
  return false;
}

type SignalField = { source: string; text: string; weight: number };

function collectSignalFields(signal: EmotionSignal): SignalField[] {
  const fields: SignalField[] = [];
  const title = typeof signal.title === "string" ? signal.title.trim() : "";
  const text = typeof signal.text === "string" ? signal.text.trim() : "";
  const primary = title || text;
  if (primary) fields.push({ source: title ? "title" : "text", text: primary, weight: 1.0 });
  if (title && text) fields.push({ source: "text", text, weight: 0.5 });
  const description = typeof signal.description === "string" ? signal.description.trim() : "";
  if (description) fields.push({ source: "description", text: description, weight: 0.5 });
  const tags = Array.isArray(signal.tags) ? signal.tags : [];
  for (let index = 0; index < tags.length; index += 1) {
    const raw = tags[index];
    const tag = typeof raw === "string" ? raw.trim() : "";
    if (!tag) continue;
    fields.push({
      source: `tag:${index}`,
      text: tag,
      weight: index === 0 ? 0.8 : 0.3,
    });
  }
  return fields;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function roundConfidence(value: number): number {
  return Math.round(clamp01(value) * 1000) / 1000;
}

type MoodScore = {
  mood: AnnotatablePetMood;
  score: number;
  hits: string[];
  priorKey: string | null;
};

/**
 * 确定性情绪匹配器（纯函数、零随机、零模型调用）：
 * 1. 标题/主文本 1.0、首个标签 0.8、简介/补充文本 0.5、次要标签 0.3 的字段权重 × 词典强度；
 * 2. 每个 mood 最多累计 2 个最强命中词，避免长标题堆词；
 * 3. 有命中时叠加类别先验；无任何命中不造情绪；
 * 4. engagement ≥ 0.6 时对已命中 mood 乘 1.0–1.25；
 * 5. 最高分 ≥ 0.6 且领先第二名 ≥ 0.2 才输出，否则 neutral；
 * 6. 同分排序固定 happy > playful > calm > comfort > scared > sad > angry。
 */
export function inferPetMood(signal: EmotionSignal): EmotionDecision {
  if (!signal || typeof signal !== "object") {
    return { mood: "neutral", confidence: 0, reason: "no-signal", matched: [] };
  }

  // 强负向口碑（屏蔽 / 不感兴趣）直接 neutral。
  const interests = Array.isArray(signal.interests) ? signal.interests : [];
  for (const item of interests) {
    if (typeof item !== "string") continue;
    const key = item.trim().toLowerCase();
    if (NEGATIVE_INTERESTS.has(key)) {
      return {
        mood: "neutral",
        confidence: 0,
        reason: `negative-interest:${key}`,
        matched: [],
      };
    }
  }

  const fields = collectSignalFields(signal).map((field) => ({
    ...field,
    lowerText: field.text.toLowerCase(),
  }));
  const categoryKey = typeof signal.category === "string" ? signal.category.trim().toLowerCase() : "";
  const priors = categoryKey ? PET_CATEGORY_PRIORS[categoryKey] : undefined;
  const engagement = typeof signal.engagement === "number" && Number.isFinite(signal.engagement)
    ? clamp01(signal.engagement)
    : 0;
  const engagementBoost = engagement >= 0.6
    ? 1 + Math.min(1, (engagement - 0.6) / 0.4) * 0.25
    : 1;

  const scored: MoodScore[] = [];
  for (const mood of MOOD_PRIORITY) {
    const hits: Array<{ term: string; score: number; order: number }> = [];
    const dictionary = PET_MOOD_KEYWORDS[mood];
    for (let order = 0; order < dictionary.length; order += 1) {
      const keyword = dictionary[order];
      let bestFieldScore = 0;
      for (const field of fields) {
        if (!field.text) continue;
        if (!hasNonNegatedTerm(field.lowerText, keyword.term)) continue;
        const score = keyword.weight * field.weight;
        if (score > bestFieldScore) bestFieldScore = score;
      }
      if (bestFieldScore > 0) {
        hits.push({ term: keyword.term, score: bestFieldScore, order });
      }
    }
    if (hits.length === 0) continue;
    // 同字段内长词已命中时不再重复累计其子串（如「治愈系」不叠加「治愈」、「萌宠」不叠加「萌」）。
    hits.sort((a, b) => (b.score - a.score) || (a.order - b.order));
    const deduped: typeof hits = [];
    for (const hit of hits) {
      const overlaps = deduped.some(
        (kept) => kept.term.includes(hit.term) || hit.term.includes(kept.term),
      );
      if (!overlaps) deduped.push(hit);
    }
    const topHits = deduped.slice(0, MAX_HITS_PER_MOOD);
    const keywordScore = topHits.reduce((sum, hit) => sum + hit.score, 0);
    const priorScore = priors?.[mood] ?? 0;
    const total = (keywordScore + priorScore) * engagementBoost;
    if (total <= 0) continue;
    scored.push({
      mood,
      score: total,
      hits: topHits.map((hit) => hit.term),
      priorKey: priorScore > 0 ? categoryKey : null,
    });
  }

  if (scored.length === 0) {
    return { mood: "neutral", confidence: 0, reason: "no-signal", matched: [] };
  }

  scored.sort((a, b) => (b.score - a.score) || (MOOD_PRIORITY.indexOf(a.mood) - MOOD_PRIORITY.indexOf(b.mood)));
  const top = scored[0];
  const second = scored[1]?.score ?? 0;

  if (top.score + EPSILON < MIN_SCORE) {
    return { mood: "neutral", confidence: 0, reason: "low-confidence", matched: [] };
  }
  if (top.score - second + EPSILON < MIN_MARGIN) {
    return { mood: "neutral", confidence: 0, reason: "low-margin", matched: [] };
  }

  const matched = [...top.hits];
  if (top.priorKey) matched.push(`category:${top.priorKey}`);
  const reasonParts = [`keywords:${top.hits.join("+")}`];
  if (top.priorKey) reasonParts.push(`category:${top.priorKey}`);
  if (engagementBoost > 1) reasonParts.push(`engagement:${engagementBoost.toFixed(3)}`);

  return {
    mood: top.mood,
    confidence: roundConfidence(top.score / 1.5),
    reason: reasonParts.join(";"),
    matched,
  };
}

// ---------------------------------------------------------------------------
// 6. 活动类别 → 情绪（与上面的类别先验同口径）
// ---------------------------------------------------------------------------

export const ACTIVITY_KIND_MOODS: Readonly<Record<string, PetMood>> = {
  code: "calm",
  document: "calm",
  meeting: "calm",
  chat: "happy",
  browser: "calm",
  design: "playful",
  game: "playful",
  // 视频不再固定 relax：交给 S3 的视频内容信号；当前 neutral 保持默认 idle。
  video: "neutral",
};

export function activityKindToMood(kind: string | undefined | null): PetMood {
  if (typeof kind !== "string") return "neutral";
  const key = kind.trim().toLowerCase();
  if (!key) return "neutral";
  return ACTIVITY_KIND_MOODS[key] ?? "neutral";
}

/** 活动类别 → 默认 state；未知 / video / 无帧回落返回 null（不覆盖当前状态）。 */
export function activityKindToState(
  kind: string | undefined | null,
  context: PickStateContext = {},
): PetState | null {
  const mood = activityKindToMood(kind);
  if (mood === "neutral") return null;
  const picked = pickStateDetail(mood, context);
  if (picked.fallback) return null;
  return picked.state;
}

// ---------------------------------------------------------------------------
// 7. 场景映射：聊天 / 待办 / 消息提醒 / 前台活动
// ---------------------------------------------------------------------------

const NOTIFICATION_URGENT_TERMS = [
  "验证码",
  "风险",
  "失败",
  "逾期",
  "异常",
  "警告",
  "紧急",
  "安全",
  "冻结",
  "扣款",
  "到期",
  "欠费",
  "停机",
  "verification code",
  "urgent",
  "risk",
  "failed",
  "overdue",
  "security alert",
];

export type SceneMoodInput = {
  scene: PetEmotionScene;
  text?: string;
  title?: string;
  tags?: readonly string[];
  category?: string;
  /** 聊天模型已经返回的旧情绪标签（优先于文本推断）。 */
  emotion?: PetEmotion;
  hasFrames?: (state: PetState) => boolean;
  vitals?: MoodVitals;
  vitalsWeights?: Readonly<Record<string, number>>;
  recentStates?: readonly PetState[];
};

export type SceneMoodDecision = EmotionDecision & {
  scene: PetEmotionScene;
  emotion: PetEmotion;
  state: PetState;
  stateFallback: boolean;
};

function firstUrgentTerm(title: string, text: string): string | null {
  const combined = `${title}\n${text}`.toLowerCase();
  if (!combined.trim()) return null;
  for (const term of NOTIFICATION_URGENT_TERMS) {
    if (combined.includes(term)) return term;
  }
  return null;
}

function sceneDecision(
  scene: PetEmotionScene,
  mood: PetMood,
  confidence: number,
  reason: string,
  matched: string[],
  options: {
    emotion?: PetEmotion;
    context?: PickStateContext;
    kind?: string;
    text?: string;
    preferredState?: PetState;
  } = {},
): SceneMoodDecision {
  const context: PickStateContext = options.preferredState
    ? { ...(options.context ?? {}), preferredState: options.preferredState }
    : (options.context ?? {});
  const picked = pickStateDetail(mood, context);
  const emotion = options.emotion
    ?? moodToPetEmotion(mood, { scene, kind: options.kind, text: options.text });
  return {
    mood,
    confidence: roundConfidence(confidence),
    reason,
    matched,
    scene,
    emotion,
    state: picked.state,
    stateFallback: picked.fallback,
  };
}

/**
 * 场景级统一决策（S2）：
 * - chat：模型标签优先，否则 inferPetMood；无情绪词 → neutral（emotion 按旧 kind 兜底）；
 * - todo-start → comfort（鼓励）；todo-reminder → calm（专注）；todo-complete → happy（庆祝）；
 * - notification：默认 calm → curious/peek；摘要含验证码/风险/失败/逾期等紧急词 → comfort 低强度；
 * - activity：按活动 kind 走 mood→state（video / 未知 → neutral 回落 idle，不覆盖），
 *   互动情绪优先跟随当前台词文本。
 */
export function resolveSceneMood(input: SceneMoodInput): SceneMoodDecision {
  const context: PickStateContext = {
    hasFrames: input.hasFrames,
    vitals: input.vitals,
    vitalsWeights: input.vitalsWeights,
    recentStates: input.recentStates,
  };
  const text = input.text ?? input.title ?? "";
  const title = input.title ?? input.text ?? "";

  switch (input.scene) {
    case "todo-start":
      return sceneDecision("todo-start", "comfort", 1, "scene:todo-start", ["todo-start"], {
        emotion: "encourage",
        context,
      });
    case "todo-reminder":
      return sceneDecision("todo-reminder", "calm", 1, "scene:todo-reminder", ["todo-reminder"], {
        emotion: "listen",
        context,
      });
    case "todo-complete":
      return sceneDecision("todo-complete", "happy", 1, "scene:todo-complete", ["todo-complete"], {
        emotion: "celebrate",
        context,
      });
    case "notification": {
      const urgent = firstUrgentTerm(title, text);
      if (urgent) {
        return sceneDecision(
          "notification",
          "comfort",
          0.9,
          `scene:notification-urgent:${urgent}`,
          [urgent],
          { emotion: "comfort", context },
        );
      }
      return sceneDecision("notification", "calm", 0.75, "scene:notification", ["notification"], {
        emotion: "curious",
        context,
        preferredState: "peek",
      });
    }
    case "chat": {
      if (input.emotion) {
        const mood = petEmotionToMood(input.emotion);
        const fallbackReason = mood === "neutral" ? `emotion-unmapped:${input.emotion}` : `model-emotion:${input.emotion}`;
        return sceneDecision("chat", mood, 1, fallbackReason, [input.emotion], {
          emotion: input.emotion,
          context,
          kind: input.category,
          text,
        });
      }
      const decision = inferPetMood({
        source: "chat",
        text,
        tags: input.tags,
        category: input.category,
      });
      return sceneDecision("chat", decision.mood, decision.confidence, decision.reason, decision.matched, {
        context,
        kind: input.category,
        text,
      });
    }
    case "activity": {
      const kindMood = activityKindToMood(input.category);
      if (kindMood === "neutral") {
        return sceneDecision("activity", "neutral", 0, "activity:neutral", [], {
          emotion: moodToPetEmotion("neutral", { scene: "activity", kind: input.category, text }),
          context,
        });
      }
      const textDecision = inferPetMood({
        source: "activity",
        text,
        tags: input.tags,
        category: input.category,
      });
      const emotionMood = textDecision.mood !== "neutral" ? textDecision.mood : kindMood;
      const emotion = moodToPetEmotion(emotionMood, {
        scene: "activity",
        kind: input.category,
        text,
      });
      return sceneDecision(
        "activity",
        kindMood,
        0.7,
        `activity:${(input.category ?? "").trim().toLowerCase()}`,
        [input.category ?? "activity"],
        { emotion, context },
      );
    }
    default:
      return sceneDecision(input.scene, "neutral", 0, "no-signal", [], { context });
  }
}
