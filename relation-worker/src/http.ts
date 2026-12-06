/**
 * HTTP 基础工具：统一 JSON 头、错误信封、请求体读取（16KB 硬上限）。
 */

import {
  CONTRACT_VERSION,
  LIMITS,
  primaryErrorCode,
  type ErrorEnvelope,
  type ValidationIssue,
} from "./contracts.ts";
import type { Env } from "./db.ts";

export interface RouteContext {
  request: Request;
  env: Env;
  url: URL;
  params: Record<string, string>;
}

export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-maltese-platform, x-maltese-app-version",
  "access-control-max-age": "86400",
} as const;

export const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-contract-version": CONTRACT_VERSION,
  ...CORS_HEADERS,
} as const;

export function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: Partial<ErrorEnvelope["error"]> = {},
): Response {
  const envelope: ErrorEnvelope = { error: { code, message, ...extra } };
  return json(envelope, status);
}

export function validationError(
  status: 400 | 413,
  issues: ValidationIssue[],
  message: string,
): Response {
  return errorResponse(status, primaryErrorCode(issues), message, { issues });
}

export type BodyResult =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; response: Response };

export interface ReadBodyOptions {
  /** 允许空请求体，并按 `{}` 处理（用于 `POST /v1/relations/invite` 这类空请求）。 */
  allowEmpty?: boolean;
  maxBytes?: number;
}

export async function readJsonBody(
  request: Request,
  options: ReadBodyOptions = {},
): Promise<BodyResult> {
  const maxBytes = options.maxBytes ?? LIMITS.requestBytes;
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    return {
      ok: false,
      response: errorResponse(413, "payload_too_large", `请求体超过 ${maxBytes}B 上限`),
    };
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    return {
      ok: false,
      response: errorResponse(
        413,
        "payload_too_large",
        `请求体 ${buffer.byteLength}B 超过 ${maxBytes}B 上限`,
      ),
    };
  }
  if (buffer.byteLength === 0) {
    if (options.allowEmpty) return { ok: true, value: {}, bytes: 0 };
    return { ok: false, response: errorResponse(400, "invalid_json", "请求体为空") };
  }
  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder().decode(buffer)) as unknown,
      bytes: buffer.byteLength,
    };
  } catch {
    return { ok: false, response: errorResponse(400, "invalid_json", "请求体不是合法 JSON") };
  }
}
