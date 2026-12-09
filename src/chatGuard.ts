// 聊天请求的「永不卡死」护栏：token 预算联动、分级超时、取消状态、对话占用标志。
//
// 全部是纯函数/常量，node --test 直接可测；PetChat.tsx 只负责把它们接到计时器与 UI 上。
// 背景：docs/chat-vs-proactive-diagnosis-2026-11-17.md —— 思考预算会把 max_tokens
// 吃光、流式空正文没有兜底、前端没有取消和分级超时，用户看到的是「一直卡住」。

import { thinkingBudget, type ThinkingDepth } from "./localChat.ts";

/**
 * 超时策略（2026-11-17 实测修正）：
 * - 本机本地引擎首次 prefill 实测可到 16–55s，**首字 8s 会误杀正常请求**；
 * - 改为「空闲超时」：只要还有事件（reasoning/delta/progress）就不算卡死；
 * - 首字（无任何事件）15s；思考档 25s；总上限 120s；一旦开始输出，只看空窗与总时长。
 */
export const CHAT_FIRST_TOKEN_TIMEOUT_MS: Record<ThinkingDepth, number> = {
  off: 15_000,
  shallow: 15_000,
  normal: 25_000,
  deep: 25_000,
};

/** 总时长上限：120s（本机实测流式 36s、非流式 55s 都可能出现，不能掐断）。 */
export const CHAT_TOTAL_TIMEOUT_MS: Record<ThinkingDepth, number> = {
  off: 300_000,
  shallow: 300_000,
  normal: 300_000,
  deep: 300_000,
};

/** 排队等待上限：一直没有事件＝可能在单槽位排队，最多等 240s（不是错误）。 */
export const CHAT_QUEUE_WAIT_MS = 240_000;

/** 已经开始输出后，允许的最长「完全没有新事件」的空窗。 */
// 本机实测：思考档位两个 chunk 之间可静默 20s+（首次 prefill 45s），20s 会误杀。
export const CHAT_IDLE_TIMEOUT_MS = 45_000;

/** 正文预算的下限（没有思考时也至少给这么多 token）。 */
export const CHAT_MIN_REPLY_TOKENS = 512;
/** 思考结束后至少留给正文的 token。 */
export const CHAT_REPLY_HEADROOM_TOKENS = 256;

/**
 * 请求真正下发的 max_tokens：`reasoningBudget + 256`（至少 512），
 * 同时不低于用户设置的上限，避免「思考把预算吃光、正文为空」。
 */
export function chatMaxTokens(configMaxTokens: number, depth: ThinkingDepth): number {
  const configured = Number.isFinite(configMaxTokens) ? Math.max(32, Math.round(configMaxTokens)) : 256;
  const budget = depth === "off" ? 0 : thinkingBudget(depth);
  const withHeadroom = budget + CHAT_REPLY_HEADROOM_TOKENS;
  const floor = depth === "off" ? configured : Math.max(CHAT_MIN_REPLY_TOKENS, withHeadroom);
  return Math.max(configured, floor, 32);
}

/** 该档位是否需要「首字超时」保护（关思考也一样要有，只是更短）。 */
export function chatTimeouts(depth: ThinkingDepth): { firstTokenMs: number; totalMs: number; idleMs: number } {
  return {
    firstTokenMs: CHAT_FIRST_TOKEN_TIMEOUT_MS[depth],
    totalMs: CHAT_TOTAL_TIMEOUT_MS[depth],
    idleMs: CHAT_IDLE_TIMEOUT_MS,
  };
}

export type StreamAbortInput = {
  /** 请求开始时间（毫秒时间戳）。 */
  startedAt: number;
  /** 最近一次收到任何事件的时间；从未收到为 null。 */
  lastActivityAt: number | null;
  now: number;
  depth: ThinkingDepth;
};

/**
 * 流式请求是否该中止（纯函数，便于单测）：
 * - 还没有任何事件：超过首字时限 → 中止；
 * - 已经开始输出：只看「空窗」是否超过 idleMs，以及总时长；
 * - 任何情况下总时长超过上限 → 中止。
 * 关键点：**已经吐出过文字的请求不会因为「首字慢」被误杀**。
 */
export function shouldAbortStream(input: StreamAbortInput): { abort: boolean; reason: string } {
  const profile = chatTimeouts(input.depth);
  const elapsed = input.now - input.startedAt;
  if (elapsed >= profile.totalMs) {
    return { abort: true, reason: `这次等了 ${Math.round(profile.totalMs / 1000)} 秒还没轮到/没结束，已停止。可以稍后再发，或调浅思考。` };
  }
  // 还没有任何事件：可能在加载、也可能在单槽位排队（队头占着不吐字）。
  // 排队不中止，只提示；只有排队等待超过上限才结束（文案走 CHAT_QUEUED，不叫超时）。
  if (input.lastActivityAt === null) {
    if (elapsed >= CHAT_QUEUE_WAIT_MS) {
      return { abort: true, reason: `前面还有请求在跑，排队 ${Math.round(CHAT_QUEUE_WAIT_MS / 1000)} 秒还没轮到，已停止。可以稍后再发，或调浅思考。` };
    }
    return { abort: false, reason: "" };
  }
  if (input.now - input.lastActivityAt >= profile.idleMs) {
    return { abort: true, reason: `已经开始输出后 ${Math.round(profile.idleMs / 1000)} 秒没有新内容，已停止。` };
  }
  return { abort: false, reason: "" };
}

/** 刚发出不到 3s：先不要下「排队」结论。 */
export const CHAT_QUEUE_HINT_AFTER_MS = 3_000;

/** 还没有任何事件、且已经等了一小会儿 → 视为「排队中」（只提示、不中止）。 */
export function isQueueing(input: StreamAbortInput): boolean {
  if (input.lastActivityAt !== null) return false;
  return input.now - input.startedAt >= CHAT_QUEUE_HINT_AFTER_MS;
}

/** 已经等超过首字时限但还没有任何事件 → 显示「排队 / 模型忙」提示（不中止）。 */
export function isLikelyQueued(input: StreamAbortInput): boolean {
  if (input.lastActivityAt !== null) return false;
  return input.now - input.startedAt >= chatTimeouts(input.depth).firstTokenMs;
}

export type ChatErrorInfo = {
  code: string;
  message: string;
  raw: string;
  /** DSH 错误的脱敏诊断详情（最多 4 行）；其它后端不填，保持旧返回结构不变。 */
  detail?: string;
};

/** 调用方已知的聊天后端；只用于错误提示归因，不影响任何后端选择。 */
export type ChatErrorBackend = "dsh" | "local" | "doubao";

/**
 * T-43（D7）：错误区的可点击下一步（最多一个主动作 + 切后端）。
 * - install-doubao：没装 CLI → 打开官方 npm 页 / 复制安装命令；
 * - login-doubao：已装且明确未登录 → `doubao_cli_login` 新控制台扫码；
 * - enterprise-doubao：需企业/团队账号 → 换账号手册 / 切 DSH·本地；
 * - storage-doubao：登录数据目录不可用 → 复制修复命令 / 切 DSH·本地；
 * - check-doubao：进程/协议/超时/未知类错误 → `doubao_cli_probe(force)` 重查；
 * - switch-dsh / switch-local：始终保留旧后端入口。
 */
export type ChatErrorAction =
  | "install-doubao"
  | "login-doubao"
  | "enterprise-doubao"
  | "storage-doubao"
  | "check-doubao"
  | "switch-dsh"
  | "switch-local";

/** 只按豆包专属错误码给动作；未知码不加动作，保留原来的「重试」。 */
export function chatErrorAction(code: string): ChatErrorAction | null {
  if (code === "CHAT_DOUBAO_MISSING") return "install-doubao";
  if (code === "CHAT_DOUBAO_AUTH") return "login-doubao";
  if (code === "CHAT_DOUBAO_ENTERPRISE") return "enterprise-doubao";
  if (code === "CHAT_DOUBAO_STORAGE") return "storage-doubao";
  if (code === "CHAT_DOUBAO_SERVICE" || code === "CHAT_DOUBAO_SECURITY") return "check-doubao";
  if (
    code === "CHAT_DOUBAO_EXIT" ||
    code === "CHAT_DOUBAO_PROTOCOL" ||
    code === "CHAT_DOUBAO_ERROR" ||
    code === "CHAT_DOUBAO_TIMEOUT"
  ) {
    return "check-doubao";
  }
  return null;
}

export type DescribeChatErrorOptions = {
  /**
   * 调用方确认的后端：仅用于区分「多后端共用同一句文案、单看字符串无法判断来源」的报错
   * （例如 `评论模型线程失败：` 在 dsh / doubao / local 三处 Rust 代码里完全同名）。
   * 不传时按未知处理，宁可落 CHAT_UNKNOWN，也不把其它后端的同名文案标成 DSH。
   */
  backend?: ChatErrorBackend;
};

type ChatErrorRule = {
  test: RegExp;
  code: string;
  message: string;
  /** true = 这条规则只对 DSH 上下文生效，避免通用词劫持本地模型 / 豆包 CLI。 */
  dshOnly?: boolean;
  /** true = 已确认是 DSH 上下文时跳过（豆包规则里的裸词不能抢 DSH 的报错）。 */
  notDsh?: boolean;
  /** 只在调用方明确 backend === 该值时生效（用于多后端同名、无法从字符串区分来源的文案）。 */
  backendOnly?: ChatErrorBackend;
  /** true = 实际展示以原始错误为主（参数类错误必须带当前值 / 可用值 / 下一步，不能被一句通用指引盖掉）。 */
  rawFirst?: boolean;
};

/**
 * DSH 专属上下文：DSH 的报错有时只剩一行 stderr（`MISSING_CREDENTIAL`、
 * `session ... does not exist`），必须靠这些专属词确认来源，否则「超时 / session /
 * ENOENT / EPERM / 没有返回」这类通用词会把本地模型和豆包 CLI 的既有错误码抢走。
 */
const DSH_CONTEXT =
  /\bDSH\b|dsh_chat|\.dsh[\\/]|dsh-chat|dsh\.cmd|DeepSeek Harness|MISSING_CREDENTIAL|DEEPSEEK_API_KEY|deepseek-(?:official|account)|headless-credentials|failed to read overlay|--session-id/i;

/** 这条原始错误是否来自 DSH CLI / 桌宠 DSH 后端（T-19-S3 的日志与 UI 也可复用）。 */
export function isDshErrorContext(raw: string): boolean {
  return DSH_CONTEXT.test(raw);
}

/** 诊断详情默认最多保留的行数：与 Rust 侧「stderr 前 4 行」对齐。 */
export const DSH_DIAGNOSTIC_MAX_LINES = 4;
/** 诊断详情默认字符上限：防止整段 Node 栈把错误提示撑爆。 */
export const DSH_DIAGNOSTIC_MAX_CHARS = 600;

export type DshDiagnosticOptions = {
  /** 最多保留的行数（默认 4）。 */
  maxLines?: number;
  /** 总字符上限（默认 600，超出部分以「…」结尾）。 */
  maxChars?: number;
  /** 额外数据目录（绝对路径）：只按精确前缀脱敏，不盲匹配所有 *\data\*。 */
  dataDirs?: string[];
};

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 自定义数据目录 → 精确前缀正则：忽略大小写，分隔符兼容 / 与 \，且不匹配更长的目录名。 */
function dataDirPattern(dir: string): RegExp | null {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const leading = /^[\\/]/.test(trimmed) ? "[\\\\/]" : "";
  const segments = trimmed.replace(/^[\\/]+/, "").split(/[\\/]+/).filter(Boolean).map(escapeRegExp);
  if (segments.length === 0) return null;
  return new RegExp(`${leading}${segments.join("[\\\\/]")}(?=[\\\\/]|$)`, "gi");
}

/**
 * 已知数据目录锚点（dsh-chat 裸目录 / dsh-chat.log / 应用数据目录 / MalteseData）：
 * 只把锚点前的路径前缀换成 `<data>`，保留锚点本身与后续相对路径。
 * 前缀段禁止空白，避免在 `cmd: E:\dsh\bin\dsh.cmd --patch E:\...\dsh-chat` 里
 * 从第一个盘符一路吞掉前序命令；用户名段单独允许空格（`C:\Users\John Doe\`）。
 */
const DSH_DATA_ANCHOR_PATH = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]+Users[\\/][^\\/\r\n"'<>|]+[\\/]|[A-Za-z]:[\\/]|[\\/](?:Users|home)[\\/][^\\/\r\n"'<>|]+[\\/])(?:[^\s\r\n"'<>|\\/]+[\\/])*?(?=(?:dsh-chat(?:\.log)?|com\.maolouis\.maltese|MalteseData)(?:[\\/]|$))`,
  "gi",
);

/**
 * DSH 诊断脱敏（纯函数，T-19-S3 的「诊断详情」直接复用）：
 * - 凭据：`DEEPSEEK_API_KEY=...`、JSON 键值（`"apiKey": "..."`）、`Bearer ...`、`sk-...`、JWT 一律打码；
 * - 路径：用户目录 → `<home>`，已知/自定义数据目录 → `<data>`，环境变量名保留、值换占位；
 * - 只保留前 `maxLines` 行（默认 4）并截断到 `maxChars` 字符（默认 600）。
 * 第二个参数兼容旧用法的数字（maxLines）；新调用建议传 `{ maxLines, maxChars, dataDirs }`。
 */
export function sanitizeDshDiagnostic(
  raw: string | null | undefined,
  options?: number | DshDiagnosticOptions,
): string {
  if (raw === null || raw === undefined) return "";
  const resolved: DshDiagnosticOptions = typeof options === "number" ? { maxLines: options } : (options ?? {});
  const maxLines = Number.isFinite(resolved.maxLines)
    ? Math.max(0, Math.floor(resolved.maxLines as number))
    : DSH_DIAGNOSTIC_MAX_LINES;
  const maxChars = Number.isFinite(resolved.maxChars)
    ? Math.max(0, Math.floor(resolved.maxChars as number))
    : DSH_DIAGNOSTIC_MAX_CHARS;
  if (maxLines === 0 || maxChars === 0) return "";

  let text = String(raw).replace(/\r\n?/g, "\n").replace(ANSI_ESCAPE, "");
  text = text
    .replace(/%USERPROFILE%/gi, "<home>")
    .replace(/%APPDATA%/gi, "<appdata>")
    .replace(/%LOCALAPPDATA%/gi, "<localappdata>")
    .replace(/%TEMP%/gi, "<temp>")
    .replace(/%TMP%/gi, "<temp>")
    .replace(/\$env:(USERPROFILE|HOME)/gi, "<home>")
    .replace(/\$env:(APPDATA|LOCALAPPDATA)/gi, "<appdata>");

  // 先处理显式传入的数据目录（精确前缀），再处理已知锚点，最后才换用户目录：
  // 这样 C:\Users\John Doe\AppData\Roaming\com.maolouis.maltese\... 不会因为
  // 用户名带空格而只脱敏一半。
  for (const dir of resolved.dataDirs ?? []) {
    const pattern = dataDirPattern(dir);
    if (pattern) text = text.replace(pattern, "<data>");
  }
  text = text.replace(DSH_DATA_ANCHOR_PATH, (match) => `<data>${match.slice(-1)}`);
  text = text
    .replace(/[A-Za-z]:[\\/]+Users[\\/][^\\/\r\n"'<>|]+/gi, "<home>")
    .replace(/[\\/](?:Users|home)[\\/][^\\/\r\n"'<>|]+/g, "<home>");

  // 凭据：JSON 键名可能带引号与空格（{"DEEPSEEK_API_KEY": "..."}），要一起覆盖。
  text = text
    .replace(/\bAuthorization\s*[:=]\s*(?:Bearer|Basic)\s+[^\s,;]+/gi, "Authorization: <redacted>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "<redacted-key>")
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g, "<redacted-token>")
    .replace(
      /(["']?)\b(DEEPSEEK_API_KEY|DEEPSEEK_KEY|api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b(["']?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "$1$2$3$4<redacted>",
    );

  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, maxLines);
  const joined = lines.join("\n");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

/**
 * DSH 细分错误（T-19-S1）：DSH CLI 与桌宠 DSH 后端的已知失败不再被吞成 CHAT_UNKNOWN。
 * 除明确带 DSH 专属词的规则外（dshOnly 规则）一律要求 `isDshErrorContext`，
 * 避免 `超时` / `session` / `ENOENT` / `EPERM` / `没有返回` 这类通用词劫持本地模型与豆包 CLI。
 */
const DSH_ERROR_RULES: ChatErrorRule[] = [
  {
    // CLI 侧：默认 deepseek-official 路由没有 DEEPSEEK_API_KEY，且未走账号路由。
    test: /MISSING_CREDENTIAL|未配置[^\n]*DEEPSEEK_API_KEY|DEEPSEEK_API_KEY[^\n]*(?:未配置|未设置|缺失|missing|not set|not configured)|deepseek-official[^\n]*(?:credential|凭据|api.?key)/i,
    code: "DSH_MISSING_CREDENTIAL",
    message: "DSH 没拿到 DeepSeek 凭据：确认凭据补丁走的是账号路由（deepseek-account），或在 DSH 里重新登录 / 设置 DEEPSEEK_API_KEY。",
    dshOnly: true,
  },
  {
    // 桌宠 dsh_cli()：全路径与常见安装目录都没找到 dsh.cmd。
    test: /没找到 DSH CLI|DSH CLI[^\n]*(?:没找到|未找到|找不到|not found|missing)|(?:没找到|找不到|未找到|not found|missing)[^\n]*dsh\.cmd|dsh\.cmd[^\n]*(?:not found|找不到|不存在|未找到)/i,
    code: "DSH_CLI_NOT_FOUND",
    message: "这台电脑没找到 DSH CLI：先安装 DeepSeek Harness，或用环境变量 MALTESE_DSH_CLI 指向 dsh.cmd，再到聊天设置点「检查 DSH」。",
    dshOnly: true,
  },
  {
    // credential_patch()：配置目录/补丁写不进去。必须排在 PATCH_MISSING 之前：
    // 报错里同时出现 “无法写入...” 与 “not found” 时，这是写入失败，不是补丁缺失。
    test: /无法创建 DSH 聊天配置目录|无法写入 DSH 凭据补丁|DSH[^\n]*(?:配置目录|凭据补丁)[^\n]*(?:无法|失败)/i,
    code: "DSH_PATCH_WRITE_FAILED",
    message: "DSH 凭据补丁写不进去：检查数据目录权限、是否多开或被杀软占用，然后重开桌宠再试。",
    dshOnly: true,
  },
  {
    // CLI 侧：--patch 指向的 overlay 不存在（Node 栈里通常是 ENOENT + failed to read overlay）。
    test: /failed to read overlay|ENOENT[^\n]*overlay|overlay[^\n]*ENOENT|(?:patch|overlay)[^\n]*(?:not found|missing|不存在|缺失)/i,
    code: "DSH_PATCH_MISSING",
    message: "DSH 的凭据补丁（overlay）缺失：删掉 <数据目录>\\dsh-chat\\headless-credentials.yml 后重开桌宠让它重写，或检查 MALTESE_DSH_CHAT_PATCH 指向的文件是否存在。",
    dshOnly: true,
  },
  {
    // CLI 侧：~/.dsh/profiles 不可写 / 被占用（EPERM + .dsh/profiles 路径）。
    test: /(?:EPERM|EACCES|permission denied|access denied|拒绝访问)[^\n]*(?:\.dsh[\\/]|profiles[\\/])|(?:\.dsh[\\/]profiles?|profiles[\\/]headless)[^\n]*(?:不可写|被占用|占用|locked|EPERM|EACCES|permission)/i,
    code: "DSH_PROFILE_UNWRITABLE",
    message: "DSH 的 headless profile 写不了：检查 %USERPROFILE%\\.dsh\\profiles 的权限、杀软占用和是否多开，处理完再重试。",
    dshOnly: true,
  },
  {
    // CLI 侧：旧 session 被清理/换机器；桌宠会自动换新会话再试一次，仍失败才显示。
    test: /session[^\n]*(?:does not exist|not found|不存在|已失效|expired)|(?:does not exist|不存在|已失效|expired)[^\n]*session/i,
    code: "DSH_SESSION_EXPIRED",
    message: "DSH 会话不存在或已失效：桌宠会自动换新会话；仍失败就清掉聊天设置里的 DSH 会话后重试。",
    dshOnly: true,
  },
  {
    // run_once()：cmd.exe / dsh.cmd 起不来（含杀软拦截、Node 缺失）。
    test: /无法启动 DSH|DSH[^\n]*(?:启动失败|spawn failed|failed to spawn)/i,
    code: "DSH_SPAWN_FAILED",
    message: "DSH 进程起不来：确认 dsh.cmd 能手动运行、Node 未被杀软拦截；仍失败就检查安全软件隔离区。",
    dshOnly: true,
  },
  {
    // run_once()：stdout/stderr 管道拿不到。
    test: /无法读取 DSH 输出|无法读取 DSH 错误输出|DSH[^\n]*输出[^\n]*(?:无法读取|读取失败)/i,
    code: "DSH_PIPE_FAILED",
    message: "DSH 的输出管道读不到：先点「重试」；反复出现就结束多余进程、检查杀软后重启桌宠。",
    dshOnly: true,
  },
  {
    // dsh_chat.rs 的 120 秒总超时。
    test: /DSH[^\n]*(?:回复)?超时|DSH[^\n]*(?:timeout|timed out)/i,
    code: "DSH_TIMEOUT",
    message: "DSH 这次 120 秒内没回完，已停止（进程已杀掉）。可以点「重试」；冷启动慢就稍后再发。",
    dshOnly: true,
  },
  {
    // 退出码 0 但 final.text 为空。
    test: /DSH 没有返回文字|DSH[^\n]*没有返回(?:文字|正文|内容)|final[^\n]*(?:empty|为空)/i,
    code: "DSH_EMPTY_FINAL",
    message: "DSH 跑完了但没给正文：可能模型路由还在初始化，可以点「重试」或换本地模型。",
    dshOnly: true,
  },
  {
    // try_wait 的 IO 失败。
    test: /等待 DSH 失败|DSH[^\n]*wait[^\n]*(?:failed|失败)/i,
    code: "DSH_WAIT_FAILED",
    message: "等待 DSH 进程时系统调用失败：重启桌宠再试；反复出现请记录错误码反馈。",
    dshOnly: true,
  },
  {
    // spawn_blocking 的线程 panic：DSH 聊天入口固定以「聊天线程失败：」开头；
    // 豆包同名字样是「豆包聊天线程失败」，前面多了「豆包」，不会被这条吃掉。
    test: /(?:^|[:\n])\s*聊天线程失败[：:]/,
    code: "DSH_WORKER_PANIC",
    message: "DSH 聊天线程异常退出：点「重试」；反复出现请重启桌宠并反馈错误码。",
  },
  {
    // 视频评论线程失败：`dsh_chat.rs:108` / `doubao_chat.rs:184` / `local_chat.rs` 三处的
    // 报错文案完全同名（`评论模型线程失败：{error}`），字符串里没有任何 backend 标记，
    // 单看文案无法安全区分来源。所以这条规则只在调用方明确 backend=dsh 时生效；
    // 未传 backend（或传了其它后端）时保持 CHAT_UNKNOWN，绝不把豆包/本地的同名 panic
    // 标成 DSH 错误。真实串的回归见 tests/chat-guard.test.mjs 的 P1-4 用例。
    test: /评论模型线程失败[：:]/,
    code: "DSH_WORKER_PANIC",
    message: "DSH 聊天线程异常退出：点「重试」；反复出现请重启桌宠并反馈错误码。",
    backendOnly: "dsh",
  },
  {
    // 明确带 `dsh:` 或「DSH 退出异常」的兜底（`\b` 防止把 xxxdsh: 之类误判成 DSH）。
    test: /\bdsh:\s|DSH\s*退出异常|DSH CLI (?:异常退出|提前结束)/i,
    code: "DSH_EXIT",
    message: "DSH CLI 异常退出（退出码与 stderr 前 4 行已记录）。可以点「重试」；反复出现就检查 DSH 安装与登录状态。",
  },
  {
    // 最终兜底：已确认是 DSH 上下文，却没命中上面任何具体码（例如 `.dsh\` 裸 stderr 栈），
    // 一律落 DSH_EXIT。放在通用规则之前，避免被本地模型的超时/空回复/鉴权规则误劫持。
    test: /(?:)/,
    code: "DSH_EXIT",
    message: "DSH CLI 异常退出（退出码与 stderr 前 4 行已记录）。可以点「重试」；反复出现就检查 DSH 安装与登录状态。",
    dshOnly: true,
  },
];

const ERROR_MAP: ChatErrorRule[] = [
  // 豆包 CLI 服务冲突：ACP 在 session/new 与 session/prompt 都会原样返回这段文案。
  // 必须放在所有兜底规则之前，否则会落到 CHAT_UNKNOWN。
  {
    test: /service_unavailable|服务(?:版本|配置)[^\n]*不一致|正在运行的 Doubao CLI 服务[^\n]*配置不一致|退出所有豆包 CLI/i,
    code: "CHAT_DOUBAO_SERVICE",
    message: "豆包 CLI 服务版本/配置不一致：请先退出所有豆包 CLI 进程（含后台 shim），再回聊天重试；仍失败就升级 CLI，或改用 DSH / 本地模型。",
  },
  // 安全拒绝：只匹配豆包/桌宠安全文案，避免被 DSH_CONTEXT 的裸词「DSH」误判成 DSH CLI 退出。
  {
    test: /bypass_permissions[^\n]*(?:豆包 CLI|桌宠已拒绝)|豆包 CLI[^\n]*bypass_permissions|桌宠已拒绝[^\n]*(?:bypass_permissions|无法确认只读边界)|豆包 CLI 没有提供 default 或 auto/i,
    code: "CHAT_DOUBAO_SECURITY",
    message: "豆包 CLI 只提供 bypass_permissions 或缺少 default/auto 安全模式，桌宠已拒绝启动以保护本机；请升级 CLI、换企业/标准账号，或改用 DSH / 本地模型。",
  },
  // 豆包 CLI 后端（T-16 / 2.0.9.1）：错误文案由 Rust 侧生成，这里再补一句「下一步怎么做」。
  // 企业/存储规则必须排在“未登录”之前：文案里可能同时带 `login_required` 或 `doubao login`。
  { test: /enterprise_required|企业账号|团队账号/i, code: "CHAT_DOUBAO_ENTERPRISE", message: "豆包 CLI 需要企业/团队账号：当前账号不是企业订阅。换企业账号登录（终端 doubao logout → doubao login），或改用 DSH / 本地模型。" },
  { test: /auth_unavailable|安全存储|无法访问登录数据/i, code: "CHAT_DOUBAO_STORAGE", message: "豆包 CLI 登录数据不可用：登录数据目录权限异常。复制修复命令处理权限（不会自动执行），或改用 DSH / 本地模型。" },
  // 只认明确“没登录”的文案；裸 `doubao login` 不再劫持企业/存储错误。
  { test: /豆包 CLI (?:还没|没有|尚未)登录|豆包 CLI 未登录|login_required|请先登录/i, code: "CHAT_DOUBAO_AUTH", message: "豆包 CLI 还没登录：先在终端跑一次 `doubao login`，再回来聊天。" },
  { test: /没找到豆包 CLI|未安装豆包 CLI/i, code: "CHAT_DOUBAO_MISSING", message: "这台电脑还没装豆包 CLI：先 `npm install -g @bytedance/doubao-cli`，再 `doubao login`；装好后到聊天设置点「检查 CLI」。" },
  { test: /豆包想调用工具|安全策略.*拒绝|拒绝并取消|permission_denials|工具被权限策略拒绝/i, code: "CHAT_DOUBAO_TOOL_DENIED", message: "豆包想读写文件或执行命令，桌宠已按安全策略拒绝并取消这一轮（只保留已经生成的正文）。需要动手请切到 DSH / 本地模型；只是闲聊的话换个说法，不要让它看文件。" },
  { test: /豆包 CLI 不接受这次的参数|豆包 CLI 只支持|推理强度|没有模型「/i, code: "CHAT_DOUBAO_ARGUMENTS", rawFirst: true, message: "豆包 CLI 不接受这次的模型/强度参数：到聊天设置里从模型列表重选（留空 = 跟随 CLI 默认），强度选可用档位或「跟随 CLI」。" },
  { test: /豆包 CLI 异常退出|豆包 CLI 提前结束|输出连接中断|退出码/i, code: "CHAT_DOUBAO_EXIT", message: "豆包 CLI 进程异常退出（已记录退出码和 stderr）。可以点「重试」；反复出现就到设置里点「检查 CLI」，或换 DSH / 本地模型。", notDsh: true },
  { test: /ACP 协议错误|协议错误|sessionId|stopReason/i, code: "CHAT_DOUBAO_PROTOCOL", message: "豆包 CLI 的 ACP 协议这次没对上（可能 CLI 版本太旧）。先把豆包 CLI 升级到 2.38 以上；仍不行就换 DSH / 本地模型。", notDsh: true },
  { test: /豆包 CLI 正忙/i, code: "CHAT_DOUBAO_BUSY", message: "豆包 CLI 正忙：等当前任务结束再发，或点「重试」。" },
  // 只匹配明确带「豆包」上下文的超时文案：通用的「输出后 45 秒没有新内容」（DSH / 本地模型）
  // 必须落到下面的 CHAT_TIMEOUT，不能被这条豆包规则抢走。
  { test: /豆包 CLI 超过|豆包这轮超过|豆包 CLI 没有回复|豆包 CLI 没有输出|豆包已经输出/i, code: "CHAT_DOUBAO_TIMEOUT", message: "豆包 CLI 这次没在限定时间内回话，已经停止（进程已杀掉），已经生成的部分会保留。可以点「重试」；连续出现就到设置里点「检查 CLI」看登录状态。" },
  { test: /豆包 CLI 出错/i, code: "CHAT_DOUBAO_ERROR", message: "豆包 CLI 这次返回错误（原因已记录到控制台），可以点「重试」，或换个模型/后端。" },
  // T-19-S1：DSH 细分错误（全部 dshOnly 规则都要求 DSH 上下文才生效）。
  ...DSH_ERROR_RULES,
  { test: /没有准备好|加载失败|模型没有|unloaded/i, code: "CHAT_MODEL_NOT_READY", message: "模型没能加载：请检查本地模型服务是否在运行、显存是否够，或聊天设置里的地址是否正确。" },
  { test: /排队|模型忙|一直忙|单槽位/i, code: "CHAT_QUEUED", message: "前面还有请求在跑，这次排队太久没轮到（已停止）。可以稍后再发，或调浅思考。" },
  { test: /(?:^|:\s*)已停止/, code: "CHAT_STOPPED", message: "已停止生成。想继续可以点「重试」或再说一句。" },
  { test: /连接不到|ECONNREFUSED|Connection refused|os error 10061/i, code: "CHAT_BACKEND_DOWN", message: "模型没能加载：请检查本地模型服务是否在运行、显存是否够，或聊天设置里的地址是否正确。" },
  { test: /没有新内容|输出后|超时|timeout|timed out/i, code: "CHAT_TIMEOUT", message: "已经输出了一部分但中途 45 秒没有新内容，已停止。可以点「重试」。\n（还没轮到属于排队，会显示「排队中…」而不是这个错误。）" },
  { test: /5\d\d|服务返回错误|请求本地模型失败|读取本地模型流失败|stream|连接被重置|reset/i, code: "CHAT_BACKEND_ERROR", message: "模型服务这次返回错误（原因已记录到控制台），稍后重试或重启模型。" },
  { test: /400|template|chat template|Bad Request/i, code: "CHAT_BAD_REQUEST", message: "模型拒绝了这次请求（可能是对话模板不兼容），已尝试去掉状态上下文重试。" },
  { test: /401|403|api.?key|鉴权|unauthorized/i, code: "CHAT_AUTH", message: "模型接口鉴权失败，请检查聊天设置里的 API Key。" },
  { test: /没有返回|空|empty/i, code: "CHAT_EMPTY", message: "模型没有返回正文，已自动重试；仍无内容请调浅思考再试。" },
];

/**
 * 豆包参数被拒时的可行动文案：必须含「当前值 + 可用值（列表，或明确的“无声明”）+ 下一步」。
 * Rust 的模型/强度解析已经把三要素写进 raw；前端只负责把它完整展示出来，
 * 不再用一句通用指引把细节盖掉（T-35 回归的正是这种「只知道参数错了」的提示）。
 */
export function doubaoArgumentMessage(raw: string): string {
  const trimmed = raw.trim();
  const detail = trimmed.replace(/^豆包 CLI 不接受这次的参数：/, "");
  const actionable = /当前值：|可用模型：|可用档位：/.test(trimmed);
  if (actionable) {
    // Rust 已经把「当前值 + 可用值 + 下一步」写全了：原样展示，别再加一层前缀。
    return trimmed;
  }
  return `豆包 CLI 不接受这次的参数：${detail}。当前值：聊天设置里的模型/强度。可用值：点「刷新模型列表」查看 CLI 实际列表；读不到时留空跟随 CLI 默认。下一步：从模型列表重选，强度选可用档位或「跟随 CLI」。`;
}

/** 把任意错误映射成中文可读原因 + 错误码（原始内容进 console）。 */
export function describeChatError(error: unknown, options?: DescribeChatErrorOptions): ChatErrorInfo {
  // Error 对象直接 JSON.stringify 会得到 "{}"：必须取 message，否则错误详情丢失。
  const raw = error instanceof Error
    ? `${error.name}: ${error.message}`
    : typeof error === "string"
      ? error
      : (() => {
          try {
            return JSON.stringify(error);
          } catch {
            return String(error);
          }
        })();
  const dshContext = isDshErrorContext(raw);
  const backend = options?.backend;
  for (const item of ERROR_MAP) {
    // dshOnly 规则只在确认是 DSH 的报错时参与匹配，绝不让通用词劫持本地模型 / 豆包 CLI。
    if (item.dshOnly && !dshContext) continue;
    // 豆包规则里的裸词（退出码 / sessionId / stopReason 等）不能抢 DSH 的报错。
    if (item.notDsh && dshContext) continue;
    // 多后端同名文案（如「评论模型线程失败」）只在调用方确认后端时参与匹配。
    if (item.backendOnly && item.backendOnly !== backend) continue;
    if (item.test.test(raw)) {
      const message = item.rawFirst ? doubaoArgumentMessage(raw) : item.message;
      const info: ChatErrorInfo = { code: item.code, message, raw };
      // DSH 码附带脱敏后的前 4 行诊断，供 UI 折叠展示；其它后端保持原返回结构。
      if (item.code.startsWith("DSH_")) info.detail = sanitizeDshDiagnostic(raw);
      return info;
    }
  }
  return { code: "CHAT_UNKNOWN", message: "模型这次没能回答（已记录原因），可以点「重试」再试一次。", raw };
}

/** 是否是「模板/请求被拒」类错误：用于自动降级为不注入状态上下文。 */
export function isTemplateRejection(error: unknown): boolean {
  // Error 对象直接 JSON.stringify 会得到 "{}"：必须取 message，否则错误详情丢失。
  const raw = error instanceof Error
    ? `${error.name}: ${error.message}`
    : typeof error === "string"
      ? error
      : (() => {
          try {
            return JSON.stringify(error);
          } catch {
            return String(error);
          }
        })();
  return /400|bad request|template|消息格式|messages/i.test(raw);
}

/** 对话占用标志：发消息时写入时间戳，主动聊天看到 60s 内有人聊天就跳过。 */
export const CHAT_BUSY_KEY = "maltese-chat-in-progress";
export const CHAT_BUSY_GRACE_MS = 60_000;

export function markChatBusy(storage: Storage | null, now: number = Date.now()): void {
  if (!storage) return;
  try {
    storage.setItem(CHAT_BUSY_KEY, String(now));
  } catch {
    // 隐私模式写不进去也不影响聊天。
  }
}

export function clearChatBusy(storage: Storage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(CHAT_BUSY_KEY);
  } catch {
    // 忽略。
  }
}

/** 主动聊天是否该让路：有人正在聊天 / 刚结束 60s 内 → 跳过。 */
export function shouldSkipProactiveForChat(
  storage: Pick<Storage, "getItem"> | null,
  now: number = Date.now(),
  graceMs: number = CHAT_BUSY_GRACE_MS,
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(CHAT_BUSY_KEY);
    if (!raw) return false;
    const startedAt = Number(raw);
    if (!Number.isFinite(startedAt)) return false;
    return now - startedAt < graceMs;
  } catch {
    return false;
  }
}

/** 失败/取消时不把思考内容当答案留在界面上。 */
export function shouldKeepReasoning(reasoningCount: number, failed: boolean): boolean {
  return !failed && reasoningCount > 0;
}

/** 只有非空正文才写入消息；取消或空正文一律不追加（避免空气泡）。 */
export function shouldPersistReply(text: string | null | undefined, cancelled: boolean): boolean {
  if (cancelled) return false;
  return Boolean(text && text.trim());
}