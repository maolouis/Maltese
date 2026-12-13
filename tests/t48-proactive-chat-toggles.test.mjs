// T-48 / Item #138：小狗主动聊天的「记录到聊天框 / 记录到小狗日记」两个独立开关。
//
// 这里锁住默认值、老配置缺键回退、4 种组合的落库行为与重启读取；
// 「两个都关但气泡照常弹」由 App.tsx 的调用顺序断言保证，真机气泡由 QA 复验。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHAT_MESSAGES_STORAGE_KEY,
  DEFAULT_PROACTIVE_CHAT_RECORD_TO_CHAT,
  DEFAULT_PROACTIVE_CHAT_RECORD_TO_DIARY,
  PET_DIARY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  loadProactiveChatLogSettings,
  normalizeProactiveChatLogSettings,
  recordProactiveSpeech,
} from "../src/proactiveChatRecord.ts";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

function readList(storage, key) {
  const raw = storage.getItem(key);
  return raw ? JSON.parse(raw) : [];
}

const SAMPLE_AT = new Date(2026, 11, 10, 12, 0, 0).getTime();

test("默认值与老配置回退：聊天框默认开、小狗日记默认关", () => {
  assert.equal(DEFAULT_PROACTIVE_CHAT_RECORD_TO_CHAT, true);
  assert.equal(DEFAULT_PROACTIVE_CHAT_RECORD_TO_DIARY, false);

  const defaults = { recordToChat: true, recordToDiary: false };
  assert.deepEqual(normalizeProactiveChatLogSettings(undefined), defaults);
  assert.deepEqual(normalizeProactiveChatLogSettings(null), defaults);
  assert.deepEqual(normalizeProactiveChatLogSettings({}), defaults);
  // 老版本只存了主动聊天总开关，没有这两个键。
  assert.deepEqual(
    normalizeProactiveChatLogSettings({ proactiveChat: true, proactiveChatMode: "state" }),
    defaults,
  );
  // 只缺一个键时，另一个键照旧生效。
  assert.deepEqual(normalizeProactiveChatLogSettings({ proactiveLogToChat: false }), {
    recordToChat: false,
    recordToDiary: false,
  });
  assert.deepEqual(normalizeProactiveChatLogSettings({ proactiveLogToDiary: true }), {
    recordToChat: true,
    recordToDiary: true,
  });
  // 被手改成非布尔值也按缺键回退，避免开关状态漂移。
  for (const bad of ["true", 1, {}, null]) {
    assert.deepEqual(
      normalizeProactiveChatLogSettings({
        proactiveLogToChat: bad,
        proactiveLogToDiary: bad,
      }),
      defaults,
      String(bad),
    );
  }

  // 没有任何设置存储时也必须回退到同一组默认值。
  assert.deepEqual(loadProactiveChatLogSettings(fakeStorage()), defaults);

  // 两个设置界面的出厂值一致：聊天框开、小狗日记关。
  const defaultsPattern = /proactiveLogToChat: true,\s*\n\s*proactiveLogToDiary: false/;
  assert.match(read("src/App.tsx"), defaultsPattern);
  assert.match(read("src/SettingsWindow.tsx"), defaultsPattern);
});

test("4 种组合各自独立落库，并在重启后准确恢复", () => {
  const combos = [
    { recordToChat: true, recordToDiary: true },
    { recordToChat: true, recordToDiary: false },
    { recordToChat: false, recordToDiary: true },
    { recordToChat: false, recordToDiary: false },
  ];

  for (const combo of combos) {
    const label = `聊天框=${combo.recordToChat} 小狗日记=${combo.recordToDiary}`;

    // 模拟“重启前存设置 → 重启后 load”：两个键都必须原样恢复。
    const settingsStorage = fakeStorage({
      [SETTINGS_STORAGE_KEY]: JSON.stringify({
        proactiveChat: true,
        proactiveLogToChat: combo.recordToChat,
        proactiveLogToDiary: combo.recordToDiary,
      }),
    });
    assert.deepEqual(loadProactiveChatLogSettings(settingsStorage), combo, `${label} 重启恢复`);
    // 其它键改了也不影响这两个开关。
    settingsStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        proactiveBubbles: false,
        proactiveLevel: 90,
        proactiveLogToChat: combo.recordToChat,
        proactiveLogToDiary: combo.recordToDiary,
      }),
    );
    assert.deepEqual(loadProactiveChatLogSettings(settingsStorage), combo, `${label} 独立恢复`);

    // 组合落库：气泡不在这个模块里，记录位置必须严格跟随开关。
    const storage = fakeStorage();
    const written = recordProactiveSpeech(" 我在这儿，别忙坏了 ", combo, { at: SAMPLE_AT, storage });
    assert.deepEqual(written, { chat: combo.recordToChat, diary: combo.recordToDiary }, label);

    const messages = readList(storage, CHAT_MESSAGES_STORAGE_KEY);
    const diary = readList(storage, PET_DIARY_STORAGE_KEY);
    assert.equal(messages.length, combo.recordToChat ? 1 : 0, `${label} 聊天框条数`);
    assert.equal(diary.length, combo.recordToDiary ? 1 : 0, `${label} 日记条数`);

    if (combo.recordToChat) {
      assert.equal(messages[0].role, "assistant");
      assert.equal(messages[0].text, "我在这儿，别忙坏了");
      assert.equal(messages[0].at, SAMPLE_AT);
    }
    if (combo.recordToDiary) {
      assert.equal(diary[0].kind, "pet");
      assert.equal(diary[0].text, "我在这儿，别忙坏了");
      assert.equal(diary[0].at, SAMPLE_AT);
      assert.equal(diary[0].date, "2026-12-10");
      assert.ok(diary[0].id);
    }
  }
});

test("只写日记时不创建聊天记录，只写聊天框时不创建日记", () => {
  const diaryOnly = fakeStorage();
  recordProactiveSpeech("只留在日记里", { recordToChat: false, recordToDiary: true }, { at: SAMPLE_AT, storage: diaryOnly });
  assert.equal(diaryOnly.getItem(CHAT_MESSAGES_STORAGE_KEY), null);
  assert.equal(readList(diaryOnly, PET_DIARY_STORAGE_KEY).length, 1);

  const chatOnly = fakeStorage();
  recordProactiveSpeech("只留在聊天框", { recordToChat: true, recordToDiary: false }, { at: SAMPLE_AT, storage: chatOnly });
  assert.equal(chatOnly.getItem(PET_DIARY_STORAGE_KEY), null);
  assert.equal(readList(chatOnly, CHAT_MESSAGES_STORAGE_KEY).length, 1);

  const none = fakeStorage();
  const written = recordProactiveSpeech("哪里都不写", { recordToChat: false, recordToDiary: false }, { at: SAMPLE_AT, storage: none });
  assert.deepEqual(written, { chat: false, diary: false });
  assert.equal(none.getItem(CHAT_MESSAGES_STORAGE_KEY), null);
  assert.equal(none.getItem(PET_DIARY_STORAGE_KEY), null);
});

test("关闭开关时不追加，已有聊天/日记记录原样保留", () => {
  const storage = fakeStorage({
    [CHAT_MESSAGES_STORAGE_KEY]: JSON.stringify([
      { id: "old-chat", role: "assistant", text: "旧消息", at: 1 },
    ]),
    [PET_DIARY_STORAGE_KEY]: JSON.stringify([
      { id: "old-diary", date: "2026-12-09", kind: "pet", text: "旧日记", at: 2 },
    ]),
  });

  recordProactiveSpeech("全关时不该出现", { recordToChat: false, recordToDiary: false }, { at: SAMPLE_AT, storage });
  assert.equal(readList(storage, CHAT_MESSAGES_STORAGE_KEY).length, 1);
  assert.equal(readList(storage, PET_DIARY_STORAGE_KEY).length, 1);

  recordProactiveSpeech("只进日记", { recordToChat: false, recordToDiary: true }, { at: SAMPLE_AT, storage });
  const messages = readList(storage, CHAT_MESSAGES_STORAGE_KEY);
  const diary = readList(storage, PET_DIARY_STORAGE_KEY);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "旧消息");
  assert.equal(diary.length, 2);
  assert.equal(diary[0].text, "旧日记");
  assert.equal(diary[1].text, "只进日记");
});

test("空行不落库，避免脏数据进入聊天或日记", () => {
  const storage = fakeStorage();
  assert.deepEqual(
    recordProactiveSpeech("   ", { recordToChat: true, recordToDiary: true }, { at: SAMPLE_AT, storage }),
    { chat: false, diary: false },
  );
  assert.equal(storage.getItem(CHAT_MESSAGES_STORAGE_KEY), null);
  assert.equal(storage.getItem(PET_DIARY_STORAGE_KEY), null);
});

test("聊天保留最近 200 条、日记保留最近 500 条，截断后仍是最新一句", () => {
  const chatSeed = Array.from({ length: 200 }, (_, index) => ({
    id: `chat-${index}`, role: "assistant", text: `旧消息${index}`, at: index,
  }));
  const diarySeed = Array.from({ length: 500 }, (_, index) => ({
    id: `diary-${index}`, date: "2026-12-09", kind: "pet", text: `旧日记${index}`, at: index,
  }));
  const storage = fakeStorage({
    [CHAT_MESSAGES_STORAGE_KEY]: JSON.stringify(chatSeed),
    [PET_DIARY_STORAGE_KEY]: JSON.stringify(diarySeed),
  });

  recordProactiveSpeech("最新一句", { recordToChat: true, recordToDiary: true }, { at: SAMPLE_AT, storage });

  const messages = readList(storage, CHAT_MESSAGES_STORAGE_KEY);
  const diary = readList(storage, PET_DIARY_STORAGE_KEY);
  assert.equal(messages.length, 200);
  assert.equal(messages.at(-1).text, "最新一句");
  assert.equal(messages[0].id, "chat-1", "最早一条应被截掉");
  assert.equal(diary.length, 500);
  assert.equal(diary.at(-1).text, "最新一句");
  assert.equal(diary.at(-1).source, "proactive");
  assert.equal(diary[0].id, "diary-1", "最早一条应被截掉");
});

test("单个渠道写入失败不影响另一渠道（quota 隔离）", () => {
  function quotaStorage(failKey) {
    const storage = fakeStorage();
    storage.setItem = (key, value) => {
      if (key === failKey) throw new Error("quota exceeded");
      storage.map.set(key, String(value));
    };
    return storage;
  }

  const chatBlocked = quotaStorage(CHAT_MESSAGES_STORAGE_KEY);
  assert.deepEqual(
    recordProactiveSpeech("聊天写不进", { recordToChat: true, recordToDiary: true }, { at: SAMPLE_AT, storage: chatBlocked }),
    { chat: false, diary: true },
  );
  assert.equal(chatBlocked.getItem(CHAT_MESSAGES_STORAGE_KEY), null);
  assert.equal(readList(chatBlocked, PET_DIARY_STORAGE_KEY).length, 1);

  const diaryBlocked = quotaStorage(PET_DIARY_STORAGE_KEY);
  assert.deepEqual(
    recordProactiveSpeech("日记写不进", { recordToChat: true, recordToDiary: true }, { at: SAMPLE_AT, storage: diaryBlocked }),
    { chat: true, diary: false },
  );
  assert.equal(readList(diaryBlocked, CHAT_MESSAGES_STORAGE_KEY).length, 1);
  assert.equal(diaryBlocked.getItem(PET_DIARY_STORAGE_KEY), null);
});

test("气泡与记录分离：先无条件入队气泡，再按开关记录", () => {
  const app = read("src/App.tsx");

  const bubbleAt = app.indexOf("bubbleQueue.streamEnd(proactiveStreamRef.id");
  const recordAt = app.indexOf("recordProactiveSpeech(line, loadProactiveChatLogSettings())");
  assert.notEqual(bubbleAt, -1, "主动气泡必须仍然无条件入队");
  assert.notEqual(recordAt, -1, "主动消息必须在写入瞬间读 storage 决定落库");
  assert.ok(bubbleAt < recordAt, "先弹气泡（入队），后按开关记录；关掉记录不影响气泡");

  // 旧的直写聊天框逻辑必须删除，否则关开关仍会写入。
  assert.doesNotMatch(app, /localStorage\.setItem\(\s*"focusd-island-pet-chat-messages"/);
  assert.match(app, /proactiveLogToChat: proactiveChatLog\.recordToChat/);
  assert.match(app, /proactiveLogToDiary: proactiveChatLog\.recordToDiary/);

  // 两个开关不进入 proactive effect 依赖数组，切换开关不会重置 30s tick / 冷却。
  const effectDeps = app.match(/}, \[\s+proactiveCharacter,[\s\S]*?\]\);/);
  assert.ok(effectDeps, "必须找到主动聊天 effect 的依赖数组");
  assert.doesNotMatch(effectDeps[0], /proactiveLogToChat|proactiveLogToDiary/);
});

test("日记条目保持 kind=pet + source=proactive，构造上下文时跳过自己说的话", () => {
  const storage = fakeStorage();
  recordProactiveSpeech("我在这儿", { recordToChat: false, recordToDiary: true }, { at: SAMPLE_AT, storage });
  const [entry] = readList(storage, PET_DIARY_STORAGE_KEY);
  assert.equal(entry.kind, "pet");
  assert.equal(entry.source, "proactive");

  const app = read("src/App.tsx");
  // loadDiaryEvents 只认 pet/todo，重启后不会把主动日记丢弃。
  assert.match(app, /event\.kind === "pet" \|\| event\.kind === "todo"/);
  assert.match(app, /source: event\.source === "proactive" \? event\.source : undefined/);
  // 构造主动上下文时跳过 source=proactive，避免自反馈。
  assert.match(app, /item\.source !== "proactive"/);
});

test("设置面板与独立设置窗口都提供两个开关，中英文文案齐全", () => {
  const app = read("src/App.tsx");
  const panel = read("src/ProactiveChatSettings.tsx");
  const settingsWindow = read("src/SettingsWindow.tsx");

  assert.match(app, /<ProactiveChatSettings/);
  assert.match(panel, /t\.settings\.proactiveChat/);
  assert.match(panel, /labels\.recordToChat/);
  assert.match(panel, /labels\.recordToDiary/);
  // 两个记录开关必须位于主开关之下、「立即试一句」自测之上。
  const mainAt = panel.indexOf("label=\"让模型观察并主动找你聊天");
  const chatAt = panel.indexOf("labels.recordToChat");
  const diaryAt = panel.indexOf("labels.recordToDiary");
  const selfTestAt = panel.indexOf("主动聊天自测");
  assert.ok(0 < mainAt && mainAt < chatAt && chatAt < diaryAt && diaryAt < selfTestAt);
  assert.match(settingsWindow, /t\.settings\.proactiveChat\.recordToChat/);
  assert.match(settingsWindow, /t\.settings\.proactiveChat\.recordToDiary/);

  const zh = read("src/i18n/locales/zh-CN.ts");
  const en = read("src/i18n/locales/en.ts");
  assert.match(zh, /recordToChat: "记录到聊天框"/);
  assert.match(zh, /recordToDiary: "记录到小狗日记"/);
  assert.match(en, /recordToChat: "Record to chat"/);
  assert.match(en, /recordToDiary: "Record to puppy diary"/);
});
