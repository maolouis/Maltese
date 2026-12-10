import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  chatThinkingPhase,
  chatThinkingText,
  sinceLastDeltaSeconds,
} from "../src/petChatThinkingPhase.ts";

function input(overrides = {}) {
  return {
    busy: true,
    hasReply: false,
    modelLoading: false,
    queueLength: 0,
    queueing: false,
    toolActive: false,
    waitSeconds: 0,
    lastDeltaAt: null,
    now: 10_000,
    thinkingOn: true,
    thinkingFallback: "小狗在想…",
    ...overrides,
  };
}

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}
test("busy + hasReply 不再显示加载模型/思考，改用距离上次正文的收尾秒数", () => {
  const text = chatThinkingText(
    input({
      hasReply: true,
      waitSeconds: 39,
      lastDeltaAt: 10_000 - 3_000,
      now: 10_000,
    }),
  );
  assert.equal(text, "已收到回复，正在结束对话…（3s）");
  assert.doesNotMatch(text, /加载模型|思考|39s/);
  assert.equal(chatThinkingPhase(input({ hasReply: true })), "post-content");
});

test("busy + !hasReply + 工具进展显示查找记忆/内部工具", () => {
  const text = chatThinkingText(input({ hasReply: false, toolActive: true, waitSeconds: 12 }));
  assert.equal(text, "正在查找记忆 / 执行内部工具…（12s）");
  assert.equal(chatThinkingPhase(input({ toolActive: true })), "tool");
});

test("lastDeltaAt 优先于总时长，未收到正文时回退总时长", () => {
  assert.equal(sinceLastDeltaSeconds(9_000, 10_000, 39), 1);
  assert.equal(sinceLastDeltaSeconds(null, 10_000, 39), 39);
  assert.equal(sinceLastDeltaSeconds(Number.NaN, 10_000, 39), 39);
  const waiting = chatThinkingText(input({ waitSeconds: 6 }));
  assert.equal(waiting, "小狗在加载模型或思考，稍等（6s）");
});

test("英文界面收尾态使用英文文案与计时格式", () => {
  const text = chatThinkingText(
    input({
      hasReply: true,
      waitSeconds: 39,
      lastDeltaAt: 10_000 - 2_000,
      now: 10_000,
      locale: "en-US",
    }),
  );
  assert.equal(text, "Reply received, finishing up... (2s)");
  assert.doesNotMatch(text, /已收到|结束对话/);
  const noSeconds = chatThinkingText(
    input({ hasReply: true, lastDeltaAt: 10_000, now: 10_000, locale: "en" }),
  );
  assert.equal(noSeconds, "Reply received, finishing up...");
  const zh = chatThinkingText(
    input({ hasReply: true, lastDeltaAt: 10_000 - 2_000, now: 10_000, locale: "zh-CN" }),
  );
  assert.equal(zh, "已收到回复，正在结束对话…（2s）");
});

test("加载、排队、首正文三种忙碌分支保持既有优先级", () => {
  assert.equal(chatThinkingPhase(input({ modelLoading: true, hasReply: true })), "model-loading");
  assert.match(chatThinkingText(input({ modelLoading: true, waitSeconds: 9 })), /正在加载本地模型/);
  assert.match(chatThinkingText(input({ queueLength: 2 })), /已排队 2 条/);
  assert.match(chatThinkingText(input({ queueing: true, waitSeconds: 4 })), /排队中…（已 4s）/);
  assert.equal(chatThinkingText(input({ busy: false })), "");
});

test("前端接线：Auto 风险横幅、StateBar 共用文案、delta 时钟已落位", () => {
  const view = read("src/PetChatView.tsx");
  const petChat = read("src/PetChat.tsx");
  const doubaoFlow = read("src/petChatDoubao.ts");
  const stateBar = read("src/PetStateBar.tsx");
  assert.match(view, /<AgentPermissionBanner backend=\{chatConfig\.backend\} \/>/);
  assert.match(view, /import \{ AgentPermissionBanner \} from "\.\/AgentPermissionBanner"/);
  assert.match(view, /<PetStateBar busy=\{busy\} busyText=\{thinkingText\}/);
  assert.match(view, /locale: t\.localeTag/);
  assert.match(stateBar, /busyText \|\| busyStateText/);
  assert.match(petChat, /streamClockRef\.current\.lastDeltaAt = Date\.now\(\)/);
  assert.match(doubaoFlow, /kind === "phase"/);
  assert.match(petChat, /permissionMode: doubaoPermissionMode/);
});

test("Auto 风险提示中英文 i18n 键同步", () => {
  const types = read("src/i18n/types.ts");
  const zh = read("src/i18n/locales/zh-CN.ts");
  const en = read("src/i18n/locales/en.ts");
  assert.match(types, /doubaoAutoPermissionNotice: string/);
  assert.match(zh, /doubaoAutoPermissionNotice:/);
  assert.match(zh, /仅支持自动权限模式/);
  assert.match(en, /doubaoAutoPermissionNotice:/);
  assert.match(en, /only supports automatic permission mode/);
});
