import assert from "node:assert/strict";
import test from "node:test";

// petChatPersona 会读 window.localStorage 并广播 CustomEvent；node 里给最小替身。
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

const dispatched = [];
globalThis.window = {
  localStorage: memoryStorage(),
  dispatchEvent: (event) => {
    dispatched.push(event);
    return true;
  },
};
globalThis.localStorage = globalThis.window.localStorage;

const {
  ASSISTANT_CHARACTER,
  DOG_PERSONA_OPTIONS,
  DOG_PERSONA_STORAGE_KEY,
  DOG_PERSONA_UPDATED_EVENT,
  dogPersonaEnabled,
  dogPersonaLabel,
  loadDogPersonaChoice,
  normalizeDogPersonaChoice,
  resolvePromptCharacter,
  saveDogPersonaChoice,
} = await import("../src/petChatPersona.ts");

test("默认跟随当前形象，非法值回退 follow", () => {
  assert.equal(loadDogPersonaChoice(), "follow");
  assert.equal(normalizeDogPersonaChoice(undefined), "follow");
  assert.equal(normalizeDogPersonaChoice("turbo"), "follow");
  assert.equal(DOG_PERSONA_OPTIONS[0].value, "follow");
  assert.equal(DOG_PERSONA_OPTIONS.find((item) => item.value === "off")?.label, "纯助手（关闭人设）");
});

test("人设选择本地持久化并广播更新事件", () => {
  const saved = saveDogPersonaChoice("off");
  assert.equal(saved, "off");
  assert.equal(globalThis.window.localStorage.getItem(DOG_PERSONA_STORAGE_KEY), "off");
  const event = dispatched.at(-1);
  assert.equal(event?.type, DOG_PERSONA_UPDATED_EVENT);
  assert.equal(event?.detail, "off");
  assert.equal(loadDogPersonaChoice(), "off");
});

test("开启/关闭的人设契约：off 传 assistant 哨兵，三个后端一致", () => {
  assert.equal(resolvePromptCharacter("off", "duo"), ASSISTANT_CHARACTER);
  assert.equal(ASSISTANT_CHARACTER, "assistant");
  assert.equal(resolvePromptCharacter("follow", "duo"), "duo");
  assert.equal(resolvePromptCharacter("follow", "xiaojimao"), "xiaojimao");
  assert.equal(resolvePromptCharacter("xiaobai", "duo"), "xiaobai");
  assert.equal(resolvePromptCharacter("xiaojimao", "xiaobai"), "xiaojimao");
  // 旧配置/脏值按默认跟随处理，不会把非法角色名发给后端。
  assert.equal(resolvePromptCharacter("bad-value", "xiaobai"), "xiaobai");
});

test("开关状态与显示名", () => {
  assert.equal(dogPersonaEnabled("follow"), true);
  assert.equal(dogPersonaEnabled("xiaojimao"), true);
  assert.equal(dogPersonaEnabled("off"), false);
  assert.equal(dogPersonaLabel("follow"), "跟随当前形象");
  assert.equal(dogPersonaLabel("off"), "纯助手（关闭人设）");
  assert.equal(dogPersonaLabel("xiaojimao"), "小鸡毛");
});

test("切换后再读回保持用户选择", () => {
  for (const choice of ["follow", "xiaobai", "xiaojimao", "duo", "off"]) {
    saveDogPersonaChoice(choice);
    assert.equal(loadDogPersonaChoice(), choice, `读回 ${choice} 不应被改写`);
  }
});
