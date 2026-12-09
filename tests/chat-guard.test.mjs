import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAT_BUSY_GRACE_MS,
  CHAT_MIN_REPLY_TOKENS,
  DSH_DIAGNOSTIC_MAX_LINES,
  chatErrorAction,
  chatMaxTokens,
  chatTimeouts,
  clearChatBusy,
  describeChatError,
  isDshErrorContext,
  isLikelyQueued,
  isQueueing,
  isTemplateRejection,
  markChatBusy,
  sanitizeDshDiagnostic,
  shouldAbortStream,
  shouldPersistReply,
  shouldSkipProactiveForChat,
} from "../src/chatGuard.ts";

/** 与 Rust 取消登记表同名语义的小型模拟：验证「按 requestId 成对登记/取出」。 */
const cancelledIds = new Set();
function markCancelledForTest(id) { cancelledIds.add(id); }
function takeCancelledForTest(id) { return cancelledIds.delete(id); }
function isCancelledForTest(id) { return cancelledIds.has(id); }

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

test("思考预算联动：max_tokens 至少是「预算 + 256」，关思考时保留用户设置", () => {
  assert.equal(chatMaxTokens(256, "off"), 256, "关思考不该被抬高");
  assert.equal(chatMaxTokens(256, "shallow"), 256 + 256);
  assert.equal(chatMaxTokens(256, "normal"), 512 + 256);
  assert.equal(chatMaxTokens(256, "deep"), 1536 + 256);
  // 用户设置本来就很大时取较大值
  assert.equal(chatMaxTokens(2048, "normal"), 2048);
  // 浅档预算 256 → 512 下限生效
  assert.equal(chatMaxTokens(32, "shallow"), CHAT_MIN_REPLY_TOKENS);
  // 异常输入不炸
  assert.equal(chatMaxTokens(Number.NaN, "off"), 256);
});

test("分级超时：首字与总时长随思考档位变化", () => {
  // 实测修正：首次 prefill 可到 16–55s，固定 8s 首字会误杀正常请求。
  assert.deepEqual(chatTimeouts("off"), { firstTokenMs: 15_000, totalMs: 300_000, idleMs: 45_000 });
  assert.deepEqual(chatTimeouts("normal"), { firstTokenMs: 25_000, totalMs: 300_000, idleMs: 45_000 });
  assert.deepEqual(chatTimeouts("deep"), { firstTokenMs: 25_000, totalMs: 300_000, idleMs: 45_000 });
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: null, now: 14_000, depth: "off" }).abort, false);
  // 没有任何事件时不再中止（可能单槽位排队/加载中），只到总时长才停
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: null, now: 16_000, depth: "off" }).abort, false);
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: null, now: 16_000, depth: "off" }).abort, false);
  assert.equal(isLikelyQueued({ startedAt: 0, lastActivityAt: null, now: 30_000, depth: "normal" }), true);
  assert.equal(isLikelyQueued({ startedAt: 0, lastActivityAt: 10_000, now: 60_000, depth: "normal" }), false);
  // 已经开始输出（哪怕是思考流）后，不能因为「首字慢」被误杀
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: 54_000, now: 55_000, depth: "normal" }).abort, false);
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: 30_000, now: 76_000, depth: "normal" }).abort, true, "45s 空窗要中止");
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: 290_000, now: 301_000, depth: "deep" }).abort, true, "总时长兜底 300s");
});

test("对话优先：正在聊天或刚结束 60s 内，主动聊天让路", () => {
  const storage = memoryStorage();
  const now = 1_000_000;
  assert.equal(shouldSkipProactiveForChat(storage, now), false, "没人聊天时不影响主动聊天");
  markChatBusy(storage, now);
  assert.equal(shouldSkipProactiveForChat(storage, now + 1_000), true);
  assert.equal(shouldSkipProactiveForChat(storage, now + CHAT_BUSY_GRACE_MS - 1), true);
  assert.equal(shouldSkipProactiveForChat(storage, now + CHAT_BUSY_GRACE_MS + 1), false);
  clearChatBusy(storage);
  assert.equal(shouldSkipProactiveForChat(storage, now + 1_000), false);
  // 坏数据/空 storage 不抛
  assert.equal(shouldSkipProactiveForChat(memoryStorage({ "maltese-chat-in-progress": "oops" }), now), false);
  assert.equal(shouldSkipProactiveForChat(null, now), false);
});

test("取消或空正文不追加消息（避免空气泡/半截回复）", () => {
  assert.equal(shouldPersistReply("你好呀", false), true);
  assert.equal(shouldPersistReply("   ", false), false);
  assert.equal(shouldPersistReply("", false), false);
  assert.equal(shouldPersistReply(null, false), false);
  assert.equal(shouldPersistReply("已经生成了一半", true), false, "用户点了停止就不再写回");
});

test("发送标记可重复覆盖、清理后不残留", () => {
  const storage = memoryStorage();
  markChatBusy(storage, 10);
  markChatBusy(storage, 20);
  assert.equal(storage.getItem("maltese-chat-in-progress"), "20");
  clearChatBusy(storage);
  assert.equal(storage.getItem("maltese-chat-in-progress"), null);
  // 存储抛错也不能影响聊天
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  assert.doesNotThrow(() => markChatBusy(broken, 1));
  assert.doesNotThrow(() => clearChatBusy(broken));
  assert.equal(shouldSkipProactiveForChat(broken, 1), false);
});
test("错误映射：连不上/超时/模板拒绝都有中文原因与错误码", () => {
  const down = describeChatError("连接不到本地模型服务（http://127.0.0.1:8080）");
  assert.equal(down.code, "CHAT_BACKEND_DOWN");
  assert.ok(down.message.includes("模型"));
  const timeout = describeChatError(new Error("已经开始输出后 45 秒没有新内容，已停止。"));
  assert.equal(timeout.code, "CHAT_TIMEOUT");
  // 负向对照：豆包 CLI 自己的空窗/总时长超时仍单独归类，不能被通用的 CHAT_TIMEOUT 吞掉。
  assert.equal(describeChatError("豆包已经输出了一部分，但 45 秒没有新内容，已停止。").code, "CHAT_DOUBAO_TIMEOUT");
  assert.equal(describeChatError("豆包这轮超过 240 秒还没答完，已经停止。").code, "CHAT_DOUBAO_TIMEOUT");
  const bad = describeChatError({ code: 400, message: "Bad Request: messages template invalid" });
  assert.equal(bad.code, "CHAT_BAD_REQUEST");
  assert.equal(isTemplateRejection({ code: 400, message: "template mismatch" }), true);
  assert.equal(isTemplateRejection("ECONNREFUSED"), false);
  const unknown = describeChatError({ weird: true });
  assert.equal(unknown.code, "CHAT_UNKNOWN");
  assert.ok(unknown.message.includes("重试"));
  assert.ok(unknown.raw.includes("weird"));
});

test("错误文案统一：加载失败 / 连不上 / 已停止 都有中文可操作原因", () => {
  const notReady = describeChatError("模型还没加载好（unloaded）");
  assert.equal(notReady.code, "CHAT_MODEL_NOT_READY");
  assert.ok(notReady.message.includes("模型没能加载"));
  const down = describeChatError("连接不到本地模型服务（http://127.0.0.1:8080/v1）");
  assert.equal(down.code, "CHAT_BACKEND_DOWN");
  assert.equal(down.message, notReady.message, "三类文案要一致");
  const stopped = describeChatError("已停止");
  assert.equal(stopped.code, "CHAT_STOPPED");
  assert.ok(stopped.message.startsWith("已停止生成"));
  const stoppedErr = describeChatError(new Error("已停止生成。"));
  assert.equal(stoppedErr.code, "CHAT_STOPPED");
});

test("排队不中止、开始输出后空窗才生效（三态）", () => {
  // 排队 200s 仍无事件：不中止（上限 240s）
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: null, now: 200_000, depth: "normal" }).abort, false);
  assert.equal(isQueueing({ startedAt: 0, lastActivityAt: null, now: 5_000, depth: "normal" }), true);
  assert.equal(isQueueing({ startedAt: 0, lastActivityAt: null, now: 1_000, depth: "normal" }), false);
  // 排队超过 240s：结束，但文案是排队（映射 CHAT_QUEUED），不是超时
  const queued = shouldAbortStream({ startedAt: 0, lastActivityAt: null, now: 245_000, depth: "normal" });
  assert.equal(queued.abort, true);
  assert.ok(queued.reason.includes("排队"));
  assert.equal(describeChatError(queued.reason).code, "CHAT_QUEUED");
  // 已开始输出：45s 空窗才中止，且映射 CHAT_TIMEOUT
  const silent = shouldAbortStream({ startedAt: 0, lastActivityAt: 100_000, now: 146_000, depth: "normal" });
  assert.equal(silent.abort, true);
  assert.ok(silent.reason.includes("输出"));
  assert.equal(describeChatError(silent.reason).code, "CHAT_TIMEOUT");
  // 已开始输出且勤快：不中止
  assert.equal(shouldAbortStream({ startedAt: 0, lastActivityAt: 140_000, now: 150_000, depth: "normal" }).abort, false);
});

test("两个聊天入口并发：各自计时/取消互不影响", () => {
  // 入口 A 排队中（无事件），入口 B 已开始输出：B 的空窗逻辑不该影响 A
  const a = { startedAt: 0, lastActivityAt: null, now: 60_000, depth: "normal" };
  const b = { startedAt: 0, lastActivityAt: 58_000, now: 60_000, depth: "normal" };
  assert.equal(shouldAbortStream(a).abort, false);
  assert.equal(shouldAbortStream(b).abort, false);
  // A 到达排队上限只结束 A；B 仍在输出
  assert.equal(shouldAbortStream({ ...a, now: 245_000 }).abort, true);
  assert.equal(shouldAbortStream({ ...b, lastActivityAt: 244_000, now: 245_000 }).abort, false);
  // 取消只按 requestId 命中：登记/取出是成对的
  const idA = "req-a";
  const idB = "req-b";
  markCancelledForTest(idA);
  assert.equal(isCancelledForTest(idB), false);
  assert.equal(takeCancelledForTest(idA), true);
  assert.equal(isCancelledForTest(idA), false, "取走后不残留");
});

test("T-19-S1 DSH 细分：缺凭据 / 找不到 CLI / 补丁缺失 / 补丁写入失败", () => {
  // CLI 侧默认 deepseek-official 路由没有 DEEPSEEK_API_KEY：不再被吞成 CHAT_UNKNOWN。
  const missing = describeChatError(
    "DSH 退出异常（1）。\ndsh: MISSING_CREDENTIAL: no credential configured for deepseek-official",
  );
  assert.equal(missing.code, "DSH_MISSING_CREDENTIAL");
  assert.match(missing.message, /DSH/);
  assert.match(missing.message, /凭据/);
  assert.equal(describeChatError("未配置 DEEPSEEK_API_KEY，无法调用默认官方路由。").code, "DSH_MISSING_CREDENTIAL");
  assert.equal(describeChatError("deepseek-official 路由缺少凭据").code, "DSH_MISSING_CREDENTIAL");
  // 只有错误码、没有 DSH 前缀的一行 stderr 也要认得。
  assert.equal(describeChatError("MISSING_CREDENTIAL").code, "DSH_MISSING_CREDENTIAL");

  // 桌宠 dsh_cli()：全路径 + 常见安装目录都没找到。
  assert.equal(
    describeChatError("没找到 DSH CLI。请安装 DeepSeek Harness，或设置环境变量 MALTESE_DSH_CLI 指向 dsh.cmd。").code,
    "DSH_CLI_NOT_FOUND",
  );
  assert.equal(describeChatError("在 PATH 里没找到「dsh.cmd」，请检查安装。").code, "DSH_CLI_NOT_FOUND");
  assert.equal(describeChatError("dsh.cmd not found in PATH").code, "DSH_CLI_NOT_FOUND");

  // CLI 侧 --patch 指向的 overlay 缺失：Node 栈里的 failed to read overlay + ENOENT。
  const patchMissing = describeChatError(
    String.raw`Error: dsh: failed to read overlay C:\Users\Administrator\AppData\Roaming\com.maolouis.maltese\dsh-chat\headless-credentials.yml: ENOENT: no such file or directory`,
  );
  assert.equal(patchMissing.code, "DSH_PATCH_MISSING");
  assert.match(patchMissing.message, /overlay/);

  // credential_patch()：目录/补丁写不进去。
  assert.equal(describeChatError("无法创建 DSH 聊天配置目录：拒绝访问。 (os error 5)").code, "DSH_PATCH_WRITE_FAILED");
  assert.equal(describeChatError("无法写入 DSH 凭据补丁：EPERM: operation not permitted").code, "DSH_PATCH_WRITE_FAILED");
});

test("T-19-S1 DSH 细分：profile 不可写 / 会话失效 / spawn / 管道失败", () => {
  const profile = describeChatError(
    String.raw`EPERM: operation not permitted, open 'C:\Users\Administrator\.dsh\profiles\headless\cordis.yml'`,
  );
  assert.equal(profile.code, "DSH_PROFILE_UNWRITABLE");
  assert.match(profile.message, /profile/);

  assert.equal(
    describeChatError('session "abc" does not exist; omit --session-id to start a new Session').code,
    "DSH_SESSION_EXPIRED",
  );
  assert.equal(describeChatError("无法启动 DSH：系统找不到指定的文件。 (os error 2)").code, "DSH_SPAWN_FAILED");
  assert.equal(describeChatError("无法读取 DSH 输出。").code, "DSH_PIPE_FAILED");
  assert.equal(describeChatError("无法读取 DSH 错误输出。").code, "DSH_PIPE_FAILED");
});

test("T-19-S1 DSH 细分：超时 / 空 final / wait 失败 / 线程 panic / 退出兜底", () => {
  assert.equal(describeChatError("DSH 回复超时了，稍后再试一次。").code, "DSH_TIMEOUT");
  assert.equal(describeChatError("DSH 没有返回文字。").code, "DSH_EMPTY_FINAL");
  assert.equal(describeChatError("等待 DSH 失败：The handle is invalid. (os error 6)").code, "DSH_WAIT_FAILED");
  // DSH 的聊天线程入口固定以「聊天线程失败：」开头。
  assert.equal(describeChatError("聊天线程失败：task 42 panicked at 'index out of bounds'").code, "DSH_WORKER_PANIC");
  assert.equal(describeChatError("Error: 聊天线程失败：task 42 panicked").code, "DSH_WORKER_PANIC");
  // 视频评论线程失败是三后端同文案，只有调用方确认 backend=dsh 时才归 DSH_WORKER_PANIC。
  assert.equal(describeChatError("评论模型线程失败：task 7 panicked", { backend: "dsh" }).code, "DSH_WORKER_PANIC");
  // 未命中的 dsh: 报错与非零退出（stderr 为空）落到 DSH_EXIT。
  assert.equal(describeChatError("DSH 退出异常（2）。").code, "DSH_EXIT");
  assert.equal(describeChatError("dsh: INTERNAL_ERROR: unexpected turn_end without final").code, "DSH_EXIT");
});

test("T-19-S1 DSH 上下文：只认 DSH 专属词，通用词不算", () => {
  assert.equal(isDshErrorContext("DSH 退出异常（1）"), true);
  assert.equal(isDshErrorContext("dsh: MISSING_CREDENTIAL"), true);
  assert.equal(isDshErrorContext("failed to read overlay: ENOENT"), true);
  assert.equal(isDshErrorContext("session ... omit --session-id to start a new Session"), true);
  assert.equal(isDshErrorContext(String.raw`C:\Users\x\.dsh\profiles\headless`), true);
  assert.equal(isDshErrorContext("豆包 CLI 超过 45 秒没有回复"), false);
  assert.equal(isDshErrorContext("已经开始输出后 45 秒没有新内容"), false);
  assert.equal(isDshErrorContext("EPERM: operation not permitted"), false);
});

test("T-19-S1 诊断脱敏：密钥 / Bearer / 用户目录 / 数据目录 / 行数与 ANSI", () => {
  const cleaned = sanitizeDshDiagnostic(
    "\u001b[31mDEEPSEEK_API_KEY=sk-abcdef123456\u001b[0m\n" +
      "Bearer abcdef1234567890\n" +
      String.raw`C:\Users\Lewis\AppData\Local\x.log` +
      "\n" +
      String.raw`E:\Maltese2\data\dsh-chat\headless-credentials.yml` +
      "\nline5",
    4,
  );
  assert.ok(cleaned.includes("DEEPSEEK_API_KEY=<redacted>"));
  assert.ok(!cleaned.includes("sk-abcdef123456"), "sk- 密钥要打码");
  assert.ok(!cleaned.includes("abcdef1234567890"), "Bearer token 要打码");
  assert.ok(cleaned.includes("Bearer <redacted>"));
  assert.ok(cleaned.includes("<home>\\AppData\\Local\\x.log"));
  assert.ok(!cleaned.includes("Lewis"), "用户名不能回显");
  assert.ok(cleaned.includes("<data>\\dsh-chat\\headless-credentials.yml"));
  assert.equal(cleaned.split("\n").length, DSH_DIAGNOSTIC_MAX_LINES);
  assert.ok(!cleaned.includes("line5"));
  assert.ok(!cleaned.includes("\u001b"), "ANSI 颜色码要清掉");

  // 纯函数边界：空值 / 0 行 / CRLF 不炸。
  assert.equal(sanitizeDshDiagnostic(null), "");
  assert.equal(sanitizeDshDiagnostic(undefined), "");
  assert.equal(sanitizeDshDiagnostic("x", 0), "");
  assert.equal(sanitizeDshDiagnostic("a\r\nb\r\nc"), "a\nb\nc");
});

test("T-19-S1 诊断详情字段：仅 DSH 错误附带，且已脱敏、最多 4 行", () => {
  const raw =
    "DSH 退出异常（1）。\n" +
    "DEEPSEEK_API_KEY=sk-live-abcdef123456 Authorization: Bearer abcdef1234567890\n" +
    String.raw`patch: E:\Maltese2\data\dsh-chat\headless-credentials.yml` +
    "\n" +
    String.raw`C:\Users\Administrator\.dsh\profiles\headless\cordis.yml` +
    "\n第 5 行不该出现";
  const info = describeChatError(raw);
  assert.equal(info.code, "DSH_EXIT");
  assert.equal(typeof info.detail, "string");
  assert.equal(info.detail.split("\n").length, DSH_DIAGNOSTIC_MAX_LINES);
  assert.ok(info.detail.includes("DEEPSEEK_API_KEY=<redacted>"));
  assert.ok(info.detail.includes("Authorization: <redacted>"));
  assert.ok(!info.detail.includes("sk-live-abcdef123456"));
  assert.ok(!info.detail.includes("abcdef1234567890"));
  assert.ok(!info.detail.includes("Administrator"));
  assert.ok(!info.detail.includes("第 5 行"));
  // 旧字段仍在：调用方读取 code/message/raw 的契约不变。
  assert.equal(info.raw, raw);
  // 非 DSH 错误不附带 detail，保持旧返回结构。
  assert.equal(describeChatError("401 unauthorized").detail, undefined);
});

test("T-19-S1 回归：DSH 规则不劫持本地模型 / 豆包 CLI 的既有错误码", () => {
  const cases = [
    ["已经开始输出后 45 秒没有新内容，已停止。", "CHAT_TIMEOUT"],
    ["豆包已经输出了一部分，但 45 秒没有新内容，已停止。", "CHAT_DOUBAO_TIMEOUT"],
    ["豆包这轮超过 240 秒还没答完，已经停止。", "CHAT_DOUBAO_TIMEOUT"],
    ["豆包 CLI 超过 45 秒没有回复，已停止（常见原因：CLI 没登录）。", "CHAT_DOUBAO_TIMEOUT"],
    ["没有返回正文（empty）", "CHAT_EMPTY"],
    ["401 unauthorized", "CHAT_AUTH"],
    ["403 forbidden", "CHAT_AUTH"],
    ["连接不到本地模型服务（ECONNREFUSED）", "CHAT_BACKEND_DOWN"],
    ["模型还没加载好（unloaded）", "CHAT_MODEL_NOT_READY"],
    ["服务返回错误：500", "CHAT_BACKEND_ERROR"],
    ["前面还有请求在跑，排队 240 秒还没轮到，已停止。", "CHAT_QUEUED"],
    ["Bad Request: messages template invalid", "CHAT_BAD_REQUEST"],
  ];
  for (const [raw, code] of cases) {
    assert.equal(describeChatError(raw).code, code, `${raw} 必须仍是 ${code}`);
  }

  // 通用词单独出现时不能触发任何 DSH 码。
  assert.notEqual(describeChatError("session does not exist").code, "DSH_SESSION_EXPIRED");
  assert.notEqual(describeChatError("EPERM: operation not permitted").code, "DSH_PROFILE_UNWRITABLE");
  assert.notEqual(describeChatError("ENOENT: no such file or directory").code, "DSH_PATCH_MISSING");
  assert.notEqual(describeChatError("评论模型线程失败：task panicked").code, "DSH_WORKER_PANIC");
  assert.notEqual(describeChatError("豆包聊天线程失败：task panicked").code, "DSH_WORKER_PANIC");

  // 豆包 ACP 的 sessionId 依旧走豆包协议码，不会被 DSH_SESSION_EXPIRED 抢走。
  assert.equal(describeChatError("豆包 CLI ACP 协议错误（-32603）：sessionId 无效").code, "CHAT_DOUBAO_PROTOCOL");
});

test("P1-1 豆包裸词规则不劫持 DSH，真实豆包零回归", () => {
  // 裸词「退出码 / sessionId / stopReason / 协议错误」在 DSH 上下文里必须归 DSH_EXIT。
  assert.equal(describeChatError("DSH CLI 异常退出（退出码 1）").code, "DSH_EXIT");
  assert.equal(describeChatError("dsh: invalid sessionId abc").code, "DSH_EXIT");
  assert.equal(describeChatError("dsh: unexpected stopReason turn_end").code, "DSH_EXIT");
  // `dsh:` 前的 \b 兜底：粘在别的单词后面的 xxxdsh: 不能被当成 DSH。
  assert.equal(describeChatError("xxxdsh: unknown error").code, "CHAT_UNKNOWN");

  // 带「豆包」上下文的真实报错仍是豆包码。
  assert.equal(describeChatError("豆包 CLI 异常退出（退出码 2）：模型参数非法").code, "CHAT_DOUBAO_EXIT");
  assert.equal(describeChatError("豆包 CLI ACP 协议错误（-32603）：sessionId 无效").code, "CHAT_DOUBAO_PROTOCOL");
  // 豆包自己不带「豆包」前缀的裸词文案也不能回归。
  assert.equal(describeChatError("输出连接中断").code, "CHAT_DOUBAO_EXIT");
  assert.equal(describeChatError("协议错误：stopReason=end_turn").code, "CHAT_DOUBAO_PROTOCOL");
});

test("P1-2 含空格用户名完整脱敏（Windows / macOS / Linux）", () => {
  const win = sanitizeDshDiagnostic(String.raw`C:\Users\John Doe\AppData\Local\x.log`);
  assert.equal(win, String.raw`<home>\AppData\Local\x.log`);
  const mac = sanitizeDshDiagnostic("/Users/John Doe/Library/Application Support/x.log");
  assert.equal(mac, "<home>/Library/Application Support/x.log");
  const linux = sanitizeDshDiagnostic("/home/John Doe/.local/share/x.log");
  assert.equal(linux, "<home>/.local/share/x.log");
  for (const value of [win, mac, linux]) assert.ok(!value.includes("Doe"), `${value} 不能残留用户名`);
});

test("P1-2 数据目录脱敏：不吞前序命令、裸目录/日志/锚点、自定义 dataDirs", () => {
  const line = sanitizeDshDiagnostic(
    String.raw`cmd: E:\dsh\bin\dsh.cmd --patch E:\Maltese2\data\dsh-chat\headless-credentials.yml`,
  );
  assert.ok(line.includes(String.raw`dsh.cmd --patch`), "不能吞掉前序命令");
  assert.ok(line.includes(String.raw`<data>\dsh-chat\headless-credentials.yml`));
  assert.ok(!line.includes("Maltese2"));

  assert.equal(sanitizeDshDiagnostic(String.raw`E:\Maltese2\data\dsh-chat`), String.raw`<data>\dsh-chat`);
  assert.equal(sanitizeDshDiagnostic(String.raw`E:\Maltese2\data\dsh-chat.log`), String.raw`<data>\dsh-chat.log`);

  const app = sanitizeDshDiagnostic(String.raw`C:\Users\Alice\AppData\Roaming\com.maolouis.maltese\paths.log`);
  assert.equal(app, String.raw`<data>\com.maolouis.maltese\paths.log`);
  assert.ok(!app.includes("Alice"));
  assert.equal(sanitizeDshDiagnostic(String.raw`E:\MalteseData\logs\run.log`), String.raw`<data>\MalteseData\logs\run.log`);

  // options.dataDirs 只做精确前缀脱敏，不盲匹配所有 *\data\*。
  assert.equal(
    sanitizeDshDiagnostic(String.raw`E:\Maltese2\data\chat.db`, { dataDirs: [String.raw`E:\Maltese2\data`] }),
    String.raw`<data>\chat.db`,
  );
  assert.equal(sanitizeDshDiagnostic(String.raw`E:\other\data\notes.txt`), String.raw`E:\other\data\notes.txt`);
});

test("P1-2 JSON 凭据脱敏与私有 ANSI CSI 剥离", () => {
  const json = sanitizeDshDiagnostic(
    JSON.stringify({ DEEPSEEK_API_KEY: "abc12345", apiKey: "xyz98765", authorization: "Basic dXNlcjpwYXNz" }),
  );
  assert.ok(!json.includes("abc12345"));
  assert.ok(!json.includes("xyz98765"));
  assert.ok(!json.includes("dXNlcjpwYXNz"));
  assert.ok(json.includes("DEEPSEEK_API_KEY"));
  assert.ok(json.includes("apiKey"));

  const ansi = sanitizeDshDiagnostic("\u001b[?25lDSH 退出异常（1）\u001b[?25h");
  assert.equal(ansi, "DSH 退出异常（1）");
  assert.ok(!ansi.includes("\u001b"));
});

test("P1-3 sanitizeDshDiagnostic options：对象签名与旧数字参数兼容", () => {
  const raw = "l1\nl2\nl3\nl4\nl5";
  assert.equal(sanitizeDshDiagnostic(raw, 2), "l1\nl2");
  assert.equal(sanitizeDshDiagnostic(raw, { maxLines: 2 }), "l1\nl2");
  assert.equal(sanitizeDshDiagnostic(raw), "l1\nl2\nl3\nl4");

  const limited = sanitizeDshDiagnostic("abcdefghijklmnopqrstuvwxyz", { maxChars: 10 });
  assert.equal(limited.length, 10);
  assert.ok(limited.endsWith("…"));
  assert.equal(sanitizeDshDiagnostic("abcdef", { maxChars: 0 }), "");
  assert.equal(sanitizeDshDiagnostic("abcdef", { maxLines: 0 }), "");
});

test("P1-4 DSH 内部优先级、.dsh 裸 stderr 兜底与死规则边界", () => {
  // 写入失败必须优先于「patch not found」。
  const write = describeChatError(String.raw`无法写入 DSH 凭据补丁：C:\tmp\patch.yml not found`);
  assert.equal(write.code, "DSH_PATCH_WRITE_FAILED");

  // 没有具体 DSH 码的 `.dsh\` 裸 stderr 也要兜底成 DSH_EXIT，并附带脱敏 detail。
  const bare = describeChatError(String.raw`Error: ENOENT: open C:\Users\Alice\.dsh\profiles\headless\cordis.yml`);
  assert.equal(bare.code, "DSH_EXIT");
  assert.equal(typeof bare.detail, "string");
  assert.ok(!bare.detail.includes("Alice"));
  assert.ok(bare.detail.includes(String.raw`<home>\.dsh\profiles`));

  // 具体码优先于兜底。
  assert.equal(describeChatError("DSH 回复超时了，稍后再试一次。").code, "DSH_TIMEOUT");

  // 真实 dsh_chat.rs:108 文案「评论模型线程失败：」在 dsh / doubao / local 三处完全同名，
  // 未传 backend（或传其它后端）时必须保持 CHAT_UNKNOWN，不能盲判成 DSH_WORKER_PANIC。
  const ambiguous = "评论模型线程失败：task panicked";
  assert.equal(describeChatError(ambiguous).code, "CHAT_UNKNOWN");
  assert.equal(describeChatError(ambiguous, { backend: "doubao" }).code, "CHAT_UNKNOWN");
  assert.equal(describeChatError(ambiguous, { backend: "local" }).code, "CHAT_UNKNOWN");
  // 调用方明确 backend=dsh 时落 DSH_WORKER_PANIC，并附脱敏 detail（用户名不回显）。
  const dshPanic = describeChatError(
    String.raw`评论模型线程失败：task panicked at C:\Users\Alice\AppData\Local\dsh-chat\x.log`,
    { backend: "dsh" },
  );
  assert.equal(dshPanic.code, "DSH_WORKER_PANIC");
  assert.equal(typeof dshPanic.detail, "string");
  assert.ok(!dshPanic.detail.includes("Alice"), "detail 不能回显用户名");
  // 豆包同名的「豆包聊天线程失败」不在这条链路里，仍保持 CHAT_UNKNOWN。
  assert.equal(describeChatError("豆包聊天线程失败：task panicked").code, "CHAT_UNKNOWN");
  // DSH 专属前缀的「聊天线程失败」仍单独归 DSH_WORKER_PANIC。
  assert.equal(describeChatError("聊天线程失败：task 42 panicked").code, "DSH_WORKER_PANIC");
});

test("P1 service_unavailable：session/new 与 session/prompt 都保留退出 CLI 引导", () => {
  const newSession = describeChatError(
    "豆包 CLI 服务版本/配置不一致（service_unavailable）。请先退出所有豆包 CLI 进程（含后台 shim），再回聊天重试。",
  );
  assert.equal(newSession.code, "CHAT_DOUBAO_SERVICE");
  assert.match(newSession.message, /退出所有豆包 CLI 进程/);
  assert.match(newSession.message, /后台 shim/);
  assert.equal(chatErrorAction(newSession.code), "check-doubao");

  const prompt = describeChatError(
    "豆包 CLI 出错：正在运行的 Doubao CLI 服务与本次请求的配置不一致。请退出所有豆包 CLI 进程后重试。",
  );
  assert.equal(prompt.code, "CHAT_DOUBAO_SERVICE");
  assert.notEqual(prompt.code, "CHAT_UNKNOWN");
  assert.match(prompt.message, /退出所有豆包 CLI 进程/);
});

test("P2 bypass 安全拒绝不被 DSH 规则劫持", () => {
  const bypass = describeChatError(
    "豆包 CLI 只提供 bypass_permissions 权限模式，桌宠已拒绝启动以保护本机安全。请换企业/标准账号，或改用 DSH / 本地模型。",
  );
  assert.equal(bypass.code, "CHAT_DOUBAO_SECURITY");
  assert.notEqual(bypass.code, "DSH_EXIT");
  assert.match(bypass.message, /bypass_permissions/);
  assert.match(bypass.message, /桌宠已拒绝启动/);
  assert.equal(chatErrorAction(bypass.code), "check-doubao");

  const noSafeMode = describeChatError(
    "豆包 CLI 没有提供 default 或 auto 权限模式，桌宠已拒绝在无法确认只读边界时运行。请升级 CLI、换账号，或改用 DSH / 本地模型。",
  );
  assert.equal(noSafeMode.code, "CHAT_DOUBAO_SECURITY");
  assert.notEqual(noSafeMode.code, "DSH_EXIT");
});

test("P1-4 生产调用点契约：chat catch 必须把当前 backend 传给 describeChatError", () => {
  // 静态契约：多后端同名文案（评论模型线程失败）只有在调用方传入 backend 时才能正确归因，
  // 所以生产 catch 必须带 { backend: chatConfig.backend }，且不允许退回单参调用。
  const source = readFileSync(new URL("../src/PetChat.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /describeChatError\(\s*reason\s*,\s*\{\s*backend:\s*chatConfig\.backend\s*\}\s*\)/,
    "PetChat.tsx 的 catch 必须调用 describeChatError(reason, { backend: chatConfig.backend })",
  );
  assert.doesNotMatch(
    source,
    /describeChatError\(\s*reason\s*\)/,
    "不要退回 describeChatError(reason) 的单参调用：同名文案会失去后端归因",
  );
});
