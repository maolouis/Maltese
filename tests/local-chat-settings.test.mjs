import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

const settings = read("src/LocalChatSettings.tsx");
const i18nTypes = read("src/i18n/types.ts");
const zh = read("src/i18n/locales/zh-CN.ts");
const en = read("src/i18n/locales/en.ts");
const localChat = read("src/localChat.ts");
const localChatRs = read("src-tauri/src/local_chat.rs");
const libRs = read("src-tauri/src/lib.rs");

test("LocalChatSettings 不再暴露 Strata 专用入口或事件绑定", () => {
  for (const forbidden of [
    "strata_launch",
    "startStrata",
    "startingStrata",
    "modelPresetStrata",
    "modelStartStrata",
    "modelStartingStrata",
    "modelStrataStarted",
    "modelStrataHint",
    "启动 Strata",
  ]) {
    assert.ok(!settings.includes(forbidden), `LocalChatSettings.tsx 仍包含 ${forbidden}`);
    assert.ok(!i18nTypes.includes(forbidden), `i18n types 仍包含 ${forbidden}`);
    assert.ok(!zh.includes(forbidden), `zh-CN 仍包含 ${forbidden}`);
    assert.ok(!en.includes(forbidden), `en 仍包含 ${forbidden}`);
  }
});

test("通用本地模型地址配置与保存链路保持不变", () => {
  // 地址输入框、保存函数、连接测试命令必须还在。
  assert.ok(settings.includes("t.chat.modelBaseUrl"), "缺少接口地址标签");
  assert.ok(settings.includes("baseUrl: event.currentTarget.value"), "接口地址输入未绑定到配置");
  assert.ok(settings.includes("saveLocalChatConfig"), "保存链路丢失");
  assert.ok(settings.includes('invoke<string[]>("local_chat_models"'), "测试连接命令丢失");
  assert.ok(settings.includes("t.chat.modelPresetOllama"), "Ollama 预设被误删");
  assert.ok(settings.includes("t.chat.modelPresetLmStudio"), "LM Studio 预设被误删");
  // 默认配置仍然留空，不预填任何一台机器的部署。
  assert.ok(localChat.includes("baseUrl: \"\""), "默认接口地址不应预填本机路径");
});

test("Rust 侧不再有 Strata 启动器与本机私有路径", () => {
  for (const forbidden of [
    "strata_launch",
    "STRATA_LAUNCHER",
    "STRATA_BASE_URL",
    "F:\\Strata",
    "F:/Strata",
  ]) {
    assert.ok(!localChatRs.includes(forbidden), `local_chat.rs 仍包含 ${forbidden}`);
    assert.ok(!libRs.includes(forbidden), `lib.rs 仍包含 ${forbidden}`);
  }
  assert.ok(!libRs.includes("C:\\Users\\Administrator"), "lib.rs 仍写死 Administrator 目录");
  assert.ok(!localChatRs.includes("C:\\Users\\Administrator"), "local_chat.rs 仍写死 Administrator 目录");
  // 通用 ensure_local_model 仍在，但只探测、不拉起外部程序。
  assert.ok(localChatRs.includes("pub async fn ensure_local_model"), "通用 ensure_local_model 被误删");
  assert.ok(localChatRs.includes("Ok(false)"), "服务未启动时应安全返回未就绪");
});
