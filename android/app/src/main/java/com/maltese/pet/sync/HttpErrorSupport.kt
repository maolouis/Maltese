package com.maltese.pet.sync

import kotlinx.serialization.decodeFromString
import okhttp3.Headers

/** 协议错误类别（纯 Kotlin 分类，供重试/退避/UI 状态映射使用）。 */
enum class ErrorKind {
    INVALID_ARGUMENT,
    UNAUTHORIZED,
    LOGIN_FAILED,
    FORBIDDEN,
    NOT_FOUND,
    PAYLOAD_TOO_LARGE,
    RATE_LIMITED,
    SYNC_DISABLED,
    SERVICE_UNAVAILABLE,
    SERVER,
    NETWORK,
    RESET_REQUIRED,
}

/**
 * 统一 HTTP 错误解析（QA D2 + RESEARCH §3.6.2 错误码完整约定表）：
 * - `retry_after_seconds` body 字段 + `Retry-After` 响应头 + 兼容 `retry_after`；
 * - `x-request-id` 响应头优先读取 requestId（允许为 null，文案绝不拼出「null」）；
 * - 403 forbidden / registration_disabled、404 not_found / device_not_found、413 payload_too_large、
 *   429 rate_limited / ip_rate_limited / ip_auth_failed、503 sync_disabled / accounts_disabled 全部精确分类，
 *   绝不把 413/403/404/sync_disabled/accounts_disabled 误判为可重试错误。
 */
object HttpErrorSupport {

    enum class Scene { SYNC, LOGIN, CHAT }

    fun parseHttpError(
        httpCode: Int,
        headers: Headers?,
        body: String,
        scene: Scene = Scene.SYNC,
    ): SyncApiException {
        val envelope = runCatching { SyncJson.decodeFromString(ErrorEnvelope.serializer(), body) }.getOrNull()
        val error = envelope?.error
        val rawCode = error?.code?.takeIf { it.isNotBlank() }
        val code = rawCode ?: when (httpCode) {
            400 -> "invalid_body"
            401 -> "unauthorized"
            403 -> "forbidden"
            404 -> "not_found"
            405 -> "method_not_allowed"
            413 -> "payload_too_large"
            429 -> "rate_limited"
            503 -> "server_error"
            in 500..599 -> "server_error"
            else -> "http_error"
        }

        val retryAfter = (error?.retryAfterSeconds
            ?: error?.retryAfterLegacy
            ?: headers?.get("Retry-After")?.trim()?.toIntOrNull())
            ?.coerceAtLeast(1)
        val requestId = headers?.get("x-request-id")?.takeIf { it.isNotBlank() }
            ?: error?.requestId?.takeIf { it.isNotBlank() }

        val kind: ErrorKind
        val retryable: Boolean
        val message: String

        when (code) {
            "unauthorized" -> {
                kind = ErrorKind.UNAUTHORIZED
                retryable = false
                message = when (scene) {
                    Scene.LOGIN -> "账号 ID 或密码错误，或该设备已被撤销"
                    Scene.CHAT -> "登录已失效，请重新登录后再聊天"
                    Scene.SYNC -> "登录已失效，请重新登录"
                }
            }
            "invalid_recovery_code", "invalid_password" -> {
                kind = ErrorKind.LOGIN_FAILED
                retryable = false
                message = "账号 ID 或密码错误，请检查后重试"
            }
            "accounts_disabled" -> {
                kind = ErrorKind.SYNC_DISABLED
                retryable = false
                message = "账号服务暂未开放"
            }
            "sync_disabled" -> {
                kind = ErrorKind.SYNC_DISABLED
                retryable = false
                message = "云端同步暂为维护关闭"
            }
            "chat_relay_disabled" -> {
                kind = ErrorKind.SYNC_DISABLED
                retryable = false
                message = "聊天中继服务暂未开启"
            }
            "registration_disabled" -> {
                kind = ErrorKind.FORBIDDEN
                retryable = false
                message = "当前未开放自助注册，请联系管理员开通账号"
            }
            "rate_limited", "ip_rate_limited", "ip_auth_failed" -> {
                kind = ErrorKind.RATE_LIMITED
                // 客户端单测与协议：429 不由 Worker 盲目重试；由 cooldownUntilMs 按 Retry-After 冷却
                retryable = false
                message = if (retryAfter != null) "请求过于频繁，请 $retryAfter 秒后重试" else "请求过于频繁，请稍后重试"
            }
            "invalid_body", "invalid_json", "invalid_format" -> {
                kind = ErrorKind.INVALID_ARGUMENT
                retryable = false
                message = if (scene == Scene.LOGIN) "账号 ID、密码或设备名格式不合法（密码需 ≥12 字符）" else "同步数据格式不合法"
            }
            "method_not_allowed" -> {
                kind = ErrorKind.INVALID_ARGUMENT
                retryable = false
                message = "同步接口方法不被允许（HTTP 405）"
            }
            "payload_too_large" -> {
                kind = ErrorKind.PAYLOAD_TOO_LARGE
                retryable = false
                message = "单批同步数据过大，请减少单批条数"
            }
            "forbidden" -> {
                kind = ErrorKind.FORBIDDEN
                retryable = false
                message = "端点/权限配置错误：账号无权访问同步服务（HTTP 403）"
            }
            "not_found", "device_not_found" -> {
                kind = ErrorKind.NOT_FOUND
                retryable = false
                message = if (code == "device_not_found") {
                    "目标设备不存在或已被撤销"
                } else if (scene == Scene.CHAT) {
                    "电脑端聊天中继接口未上线或未开通（HTTP 404）"
                } else {
                    "端点/权限配置错误：服务器尚未开通同步接口（HTTP 404）"
                }
            }
            "pc_offline" -> {
                kind = ErrorKind.SERVICE_UNAVAILABLE
                retryable = false
                message = "电脑不在线，无法回复"
            }
            "database_unavailable" -> {
                kind = ErrorKind.SERVICE_UNAVAILABLE
                retryable = true
                message = "同步服务暂时不可用，请稍后重试"
            }
            "internal_error", "server_error", "unavailable" -> {
                kind = if (httpCode >= 500) ErrorKind.SERVER else ErrorKind.SERVICE_UNAVAILABLE
                retryable = httpCode in 500..599
                message = "同步服务暂时不可用" + (requestId?.let { "（request_id: $it）" } ?: "")
            }
            "reset_required" -> {
                kind = ErrorKind.RESET_REQUIRED
                retryable = false
                message = error?.message?.takeIf { it.isNotBlank() } ?: "同步基线需要重置"
            }
            else -> {
                when {
                    httpCode in 500..599 -> {
                        kind = ErrorKind.SERVER
                        retryable = true
                        message = "同步服务暂时不可用" + (requestId?.let { "（request_id: $it）" } ?: "")
                    }
                    httpCode == 401 -> {
                        kind = ErrorKind.UNAUTHORIZED
                        retryable = false
                        message = "登录已失效，请重新登录"
                    }
                    else -> {
                        kind = ErrorKind.SERVICE_UNAVAILABLE
                        retryable = false
                        message = "请求失败（HTTP $httpCode）" + (requestId?.let { "（request_id: $it）" } ?: "")
                    }
                }
            }
        }

        return SyncApiException(
            code = code,
            message = message,
            retryAfterSeconds = retryAfter,
            requestId = requestId,
            httpStatus = httpCode,
            kind = kind,
            retryableOverride = retryable,
        )
    }
}
