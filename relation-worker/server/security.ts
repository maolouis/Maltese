/**
 * 安全响应头、CORS 与日志脱敏（T-31 / S4）。
 *
 * 铁律：
 *  - 日志永远不出现 Authorization / token / invite code / 请求体 / query；
 *  - 响应统一补安全头，未知路径也不返回 HTML；
 *  - CORS 默认 `*` 保持 15 条契约 parity；收紧时反射 origin 并加 Vary。
 */

const TOKEN_LIKE = /[0-9a-f]{32,}/gi;
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EIGHT_DIGITS = /(^|[^0-9])(\d{8})(?=$|[^0-9])/g;
const SENSITIVE_KEY =
  /(authorization|token|secret|password|passwd|invite|bootstrap|recovery|code_hash|api[_-]?key)/i;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-robots-tag": "noindex, nofollow, noarchive",
  "access-control-expose-headers": "retry-after, x-request-id, x-contract-version",
});

/** 只允许从 Node 请求转发到 Worker 的请求头（其余一律丢弃）。 */
export const FORWARDED_REQUEST_HEADERS: readonly string[] = Object.freeze([
  "authorization",
  "content-type",
  "x-maltese-platform",
  "x-maltese-app-version",
  "user-agent",
]);

export function applySecurityHeaders(headers: Headers): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
}

/**
 * CORS：allowedOrigins 为 ["*"] 时保持 Worker 既有的 `*`；
 * 收紧时只有命中列表的 origin 才回填，避免浏览器误判。
 */
export function applyCorsHeaders(
  headers: Headers,
  allowedOrigins: readonly string[],
  requestOrigin: string | null,
): void {
  const wildcard = allowedOrigins.includes("*");
  if (wildcard) {
    headers.set("access-control-allow-origin", "*");
    return;
  }
  const allowed = requestOrigin !== null && allowedOrigins.includes(requestOrigin);
  if (allowed) {
    headers.set("access-control-allow-origin", requestOrigin);
    appendVary(headers, "Origin");
  } else {
    headers.delete("access-control-allow-origin");
  }
}

export function appendVary(headers: Headers, value: string): void {
  const current = headers.get("vary");
  if (!current) {
    headers.set("vary", value);
    return;
  }
  const parts = current.split(",").map((item) => item.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) headers.set("vary", `${current}, ${value}`);
}

/**
 * 日志里的路径：去掉 query、UUID/长 hex 降级为 :id/:redacted、8 位数字降级为 :code。
 * 这样即便攻击者把 token 塞进 URL，也不会进 journal。
 */
export function redactPath(pathname: string): string {
  const withoutQuery = pathname.split("?")[0] ?? pathname;
  return withoutQuery
    .replace(UUID_LIKE, ":id")
    .replace(TOKEN_LIKE, ":redacted")
    .replace(EIGHT_DIGITS, "$1:code")
    .slice(0, 200);
}

/** IPv4 只保留前两段，IPv6 只保留 /64 前缀的粗粒度形态。 */
export function maskIp(ip: string): string {
  if (ip === "local" || ip.length === 0) return "local";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const [a, b] = ip.split(".");
    return `${a}.${b}.*.*`;
  }
  const normalized = ip.replace(/^::ffff:/i, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) {
    const [a, b] = normalized.split(".");
    return `${a}.${b}.*.*`;
  }
  return `${ip.slice(0, Math.min(ip.length, 19))}…`;
}

function redactString(value: string): string {
  return value
    .replace(TOKEN_LIKE, ":redacted")
    .slice(0, 300);
}

/**
 * 结构化日志字段清洗：敏感 key 整个替换，字符串里的长 hex 也替换。
 * 递归深度与数组长度都有上限，避免异常对象把日志撑爆。
 */
export function sanitizeLogFields(
  fields: Record<string, unknown> | undefined,
  depth = 0,
): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  const keys = Object.keys(fields).slice(0, 20);
  for (const key of keys) {
    if (SENSITIVE_KEY.test(key)) {
      // 布尔值只表示“是否配置”，不泄漏明文；其余敏感键整体抹掉。
      out[key] = typeof fields[key] === "boolean" ? fields[key] : ":redacted";
      continue;
    }
    const value = fields[key];
    out[key] = sanitizeValue(value, depth);
  }
  return out;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Error) {
    const name = value.name;
    const message = redactString(value.message);
    const code = (value as { code?: unknown }).code;
    return { name, message, code: typeof code === "string" ? redactString(code) : undefined };
  }
  if (depth >= 3) return "[depth-limit]";
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === "object") {
    const nested: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
      nested[key] = SENSITIVE_KEY.test(key)
        ? (typeof item === "boolean" ? item : ":redacted")
        : sanitizeValue(item, depth + 1);
    }
    return nested;
  }
  return "[unserializable]";
}
