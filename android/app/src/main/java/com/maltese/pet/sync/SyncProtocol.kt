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
    const val MAX_PUSH_BODY_BYTES = 16 * 1024
    const val MAX_PULL_LIMIT = 200
    const val MAX_MANIFEST_ENTRIES = 50
    const val MAX_SYNC_PAGES = 20
    const val TOMBSTONE_RETENTION_MS = 90L * 24 * 60 * 60 * 1000
    const val OP_IDEMPOTENCY_RETENTION_MS = 7L * 24 * 60 * 60 * 1000
    const val CLOCK_SKEW_WARN_MS = 5L * 60 * 1000
    const val CLIENT_VERSION = "0.1.0-mvp"
    const val PLATFORM = "android"
}

/** 待办条目（桌面端与 Android 共用的协议模型；时间字段均为毫秒时间戳）。 */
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
    @SerialName("todo_seq") val todoSeq: Long = 0L,
    @SerialName("todo_has_more") val todoHasMore: Boolean = false,
    val todos: List<TodoItem> = emptyList(),
    @SerialName("mobile_manifest") val mobileManifest: MobileManifest = MobileManifest(),
)

@Serializable
data class ErrorEnvelope(
    val error: ErrorBody,
)

@Serializable
data class ErrorBody(
    val code: String = "unknown",
    val message: String = "",
    @SerialName("retry_after") val retryAfter: Int? = null,
    @SerialName("request_id") val requestId: String? = null,
)

@Serializable
data class OkResponse(
    val ok: Boolean = false,
)

/** 账号 v2 登录（复用 relation-worker 既有 /v2/auth/login）。 */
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