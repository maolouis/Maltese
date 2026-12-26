package com.maltese.pet.sync

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** 全局 JSON 配置：容忍服务端新增字段；字段名一律按协议 snake_case。 */
val SyncJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
}

/** 协议上限与常量（与 docs/android-todo-sync-protocol.md 保持一致）。 */
object SyncLimits {
    const val MAX_TITLE_LENGTH = 500
    const val MAX_ID_LENGTH = 96
    const val MAX_PUSH_OPS = 20
    /** 协议/服务端硬上限 16KB（relation-worker LIMITS.requestBytes = 16 * 1024）。 */
    const val MAX_PUSH_BODY_BYTES = 16 * 1024
    /** 客户端分包预算 12KB 安全目标（12000 字节 UTF-8，含 JSON 包装与逗号），低于服务端 16KB 硬上限。 */
    const val MAX_PUSH_BATCH_BYTES = 12_000
    /** outbox 最大暂存条数（超出时按 item.id 合并去重，保证有界）。 */
    const val MAX_OUTBOX_ITEMS = 1000
    /** 单次同步运行的 push/pull 请求轮次上限，防服务端异常导致死循环。 */
    const val MAX_SYNC_PAGES = 20
    /** rebuildFromServer 全量重拉的最大分页页数（安全上限 50 页，超出留待下轮继续）。 */
    const val MAX_REBUILD_PAGES = 50
    const val MAX_PULL_LIMIT = 200
    /** 单次同步 run 内 reset_required 全量重建最多执行 1 次，超过立即中止防 reset 死循环。 */
    const val MAX_RESET_REBUILDS_PER_RUN = 1
    const val MAX_MANIFEST_ENTRIES = 50
    /** 客户端响应防御上限 64KB（协议规定响应 ≤64KB，由服务端 48KB 分页预算保证）。 */
    const val MAX_RESPONSE_BYTES = 64 * 1024
    const val TOMBSTONE_RETENTION_MS = 90L * 24 * 60 * 60 * 1000
    const val OP_IDEMPOTENCY_RETENTION_MS = 7L * 24 * 60 * 60 * 1000
    const val CLOCK_SKEW_WARN_MS = 5L * 60 * 1000
    const val CLIENT_VERSION = "0.1.0-mvp"
    const val PLATFORM = "android"

    /** relation-worker account-v2.ts 校验：password.length >= 12 且 UTF-8 <= 256 字节。 */
    const val PASSWORD_MIN_LENGTH = 12
    const val PASSWORD_MAX_UTF8_BYTES = 256
    const val DEVICE_NAME_MAX_LENGTH = 32

    /** reset_reason 取值。 */
    const val RESET_CLOUD_CLEARED = "cloud_cleared"
    const val RESET_RETENTION_EXPIRED = "retention_expired"
    const val RESET_CURSOR_AHEAD = "cursor_ahead"
}

/** 待办条目（桌面端与 Android 共用的协议模型；JSON 字段严格 snake_case，时间字段均为毫秒时间戳）。 */
@Serializable
data class TodoItem(
    val id: String,
    val title: String,
    val completed: Boolean = false,
    @SerialName("created_at") val createdAt: Long = 0L,
    @SerialName("completed_at") val completedAt: Long? = null,
    @SerialName("started_at") val startedAt: Long? = null,
    @SerialName("active_since") val activeSince: Long? = null,
    @SerialName("elapsed_ms") val elapsedMs: Long = 0L,
    @SerialName("updated_at_ms") val updatedAtMs: Long = 0L,
    val deleted: Boolean = false,
    @SerialName("server_seq") val serverSeq: Long = 0L,
    @SerialName("updated_by_device_id") val updatedByDeviceId: String? = null,
)

@Serializable
data class PushOp(
    @SerialName("op_id") val opId: String,
    val item: TodoItem,
)

@Serializable
data class PushRequest(
    val ops: List<PushOp>,
)

@Serializable
data class PushResult(
    @SerialName("op_id") val opId: String,
    val status: String,
    val item: TodoItem? = null,
) {
    companion object {
        const val STATUS_APPLIED = "applied"
        const val STATUS_STALE = "stale"
    }
}

@Serializable
data class PushResponse(
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    @SerialName("todo_seq") val todoSeq: Long = 0L,
    val results: List<PushResult> = emptyList(),
)

@Serializable
data class TodoPullResponse(
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    val items: List<TodoItem> = emptyList(),
    @SerialName("next_seq") val nextSeq: Long = 0L,
    @SerialName("has_more") val hasMore: Boolean = false,
    @SerialName("reset_required") val resetRequired: Boolean = false,
    @SerialName("reset_reason") val resetReason: String? = null,
)

@Serializable
data class MobileManifestEntry(
    val id: String,
    val name: String,
    val kind: String,
    val route: String,
)

@Serializable
data class MobileManifest(
    val seq: Long = 0L,
    @SerialName("updated_at_ms") val updatedAtMs: Long = 0L,
    val entries: List<MobileManifestEntry> = emptyList(),
)

@Serializable
data class SnapshotResponse(
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    /** 账号全局头部序号（仅供诊断展示；客户端任何情况下绝不用它推进拉取游标！QA D1 / NEW-1）。 */
    @SerialName("todo_seq") val todoSeq: Long = 0L,
    /** 本页续拉游标（= 本页最后一条 server_seq；0 行时回显请求游标）。客户端唯一续拉依据。 */
    @SerialName("next_seq") val nextSeq: Long? = null,
    @SerialName("todo_has_more") val todoHasMore: Boolean = false,
    @SerialName("reset_required") val resetRequired: Boolean = false,
    @SerialName("reset_reason") val resetReason: String? = null,
    val todos: List<TodoItem> = emptyList(),
    @SerialName("mobile_manifest") val mobileManifest: MobileManifest = MobileManifest(),
)

@Serializable
data class ErrorEnvelope(
    val error: ErrorBody,
)

/**
 * 服务端错误体（relation-worker ErrorEnvelope）：
 * - 限流实际字段为 `retry_after_seconds`（同时带 `Retry-After` 响应头），兼容旧 `retry_after`；
 * - `request_id` 通常在响应头 `x-request-id` 中（body 内可选，允许为 null）。
 */
@Serializable
data class ErrorBody(
    val code: String = "unknown",
    val message: String = "",
    @SerialName("retry_after_seconds") val retryAfterSeconds: Int? = null,
    @SerialName("retry_after") val retryAfterLegacy: Int? = null,
    @SerialName("request_id") val requestId: String? = null,
) {
    val retryAfter: Int?
        get() = retryAfterSeconds ?: retryAfterLegacy
}

@Serializable
data class OkResponse(
    val ok: Boolean = false,
    @SerialName("head_seq") val headSeq: Long? = null,
)

/** 账号 v2 登录（POST /v2/auth/login，服务端严格白名单只允许这 3 个字段）。 */
@Serializable
data class AuthLoginRequest(
    @SerialName("account_id") val accountId: String,
    @SerialName("device_name") val deviceName: String,
    val password: String,
)

@Serializable
data class AuthLoginResponse(
    @SerialName("account_id") val accountId: String,
    @SerialName("device_id") val deviceId: String,
    @SerialName("device_token") val deviceToken: String,
    @SerialName("refresh_token") val refreshToken: String,
    @SerialName("recovery_code") val recoveryCode: String? = null,
)

/** 刷新 device_token（POST /v1/auth/refresh，只允许 refresh_token 字段）。 */
@Serializable
data class AuthRefreshRequest(
    @SerialName("refresh_token") val refreshToken: String,
)

/** 服务端 handleRefresh 仅返回新的 device_token（refresh_token 不轮换，保持原值）。 */
@Serializable
data class AuthRefreshResponse(
    @SerialName("device_token") val deviceToken: String,
    @SerialName("refresh_token") val refreshToken: String? = null,
)

@Serializable
data class RevokeDeviceResponse(
    @SerialName("device_id") val deviceId: String = "",
    val revoked: Boolean = false,
)
