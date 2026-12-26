package com.maltese.pet.sync

import com.maltese.pet.BuildConfig

import java.io.IOException
import java.net.UnknownServiceException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** 同步服务 API 抽象，便于单元测试注入假实现。 */
interface SyncApi {
    suspend fun push(ops: List<PushOp>): PushResponse
    suspend fun snapshot(todoSeq: Long, manifestSeq: Long): SnapshotResponse
    suspend fun pullTodos(sinceSeq: Long, limit: Int = SyncLimits.MAX_PULL_LIMIT): TodoPullResponse
    suspend fun getManifest(): MobileManifest
    suspend fun deleteAllData(): OkResponse

    /** 兼容别名（文档与历史调用名称）。 */
    suspend fun fetchManifest(): MobileManifest = getManifest()
    suspend fun clearCloudData(): OkResponse = deleteAllData()
}

class SyncApiException(
    val code: String,
    override val message: String,
    val retryAfterSeconds: Int? = null,
    val requestId: String? = null,
    val httpStatus: Int? = null,
    val kind: ErrorKind = defaultKind(code, httpStatus),
    retryableOverride: Boolean? = null,
) : Exception(message) {
    val retryAfter: Int?
        get() = retryAfterSeconds

    /**
     * 仅网络错误与可重试 5xx（database_unavailable、internal_error、普通 5xx）触发重试；
     * 401/400/403/404/413/429/503 sync_disabled/503 accounts_disabled 一律不可盲目重试。
     */
    val retryable: Boolean = retryableOverride ?: when (code) {
        "network_error" -> true
        "sync_disabled", "accounts_disabled", "unauthorized", "forbidden", "not_found",
        "payload_too_large", "invalid_body", "invalid_json", "rate_limited", "ip_rate_limited",
        "ip_auth_failed", "pc_offline", "reset_required" -> false
        else -> (httpStatus ?: 0) in 500..599
    }

    private companion object {
        fun defaultKind(code: String, httpStatus: Int?): ErrorKind = when (code) {
            "network_error" -> ErrorKind.NETWORK
            "unauthorized" -> ErrorKind.UNAUTHORIZED
            "invalid_body", "invalid_json", "invalid_format" -> ErrorKind.INVALID_ARGUMENT
            "payload_too_large" -> ErrorKind.PAYLOAD_TOO_LARGE
            "forbidden", "registration_disabled" -> ErrorKind.FORBIDDEN
            "not_found", "device_not_found" -> ErrorKind.NOT_FOUND
            "rate_limited", "ip_rate_limited", "ip_auth_failed" -> ErrorKind.RATE_LIMITED
            "sync_disabled", "accounts_disabled" -> ErrorKind.SYNC_DISABLED
            "reset_required" -> ErrorKind.RESET_REQUIRED
            "database_unavailable" -> ErrorKind.SERVICE_UNAVAILABLE
            "internal_error", "server_error", "unavailable" -> if ((httpStatus ?: 500) >= 500) ErrorKind.SERVER else ErrorKind.SERVICE_UNAVAILABLE
            else -> if ((httpStatus ?: 0) >= 500) ErrorKind.SERVER else ErrorKind.SERVICE_UNAVAILABLE
        }
    }
}

class HttpSyncApi(
    baseUrl: String,
    private val tokenProvider: () -> String?,
    private val client: OkHttpClient = defaultClient(),
    allowCleartextLoopback: Boolean = BuildConfig.ALLOW_CLEARTEXT_LOOPBACK,
) : SyncApi {

    // QA D13：构造时即校验并归一化 baseUrl（scheme/host/port/userinfo/query/fragment 全部把关）
    private val normalizedBaseUrl: String = when (val check = EndpointPolicy.normalizeBaseUrl(baseUrl, allowCleartextLoopback)) {
        is EndpointCheck.Valid -> check.baseUrl
        is EndpointCheck.Invalid -> throw IllegalArgumentException(check.reason)
    }

    override suspend fun push(ops: List<PushOp>): PushResponse {
        if (ops.isEmpty()) {
            throw SyncApiException("invalid_body", "push ops 不能为空", kind = ErrorKind.INVALID_ARGUMENT)
        }
        if (ops.size > SyncLimits.MAX_PUSH_OPS) {
            throw SyncApiException("invalid_body", "单批最多推送 ${SyncLimits.MAX_PUSH_OPS} 条", httpStatus = null, kind = ErrorKind.INVALID_ARGUMENT)
        }
        for (op in ops) {
            if (op.opId.isBlank() || op.item.id.isBlank() || op.item.id.length > SyncLimits.MAX_ID_LENGTH) {
                throw SyncApiException("invalid_body", "同步条目 ID 不合法", kind = ErrorKind.INVALID_ARGUMENT)
            }
            val titleError = if (op.item.deleted) null else TodoMerge.validateTitle(op.item.title)
            if (titleError != null) {
                throw SyncApiException("invalid_body", titleError, kind = ErrorKind.INVALID_ARGUMENT)
            }
        }
        val bodyText = SyncJson.encodeToString(PushRequest(ops))
        if (bodyText.toByteArray(Charsets.UTF_8).size > SyncLimits.MAX_PUSH_BODY_BYTES) {
            throw SyncApiException("payload_too_large", "单批同步数据超过 16KB 上限，请减少单批条数", kind = ErrorKind.PAYLOAD_TOO_LARGE)
        }
        return send(
            PushResponse.serializer(),
            Request.Builder()
                .url("$normalizedBaseUrl/v1/sync/todos/push")
                .post(bodyText.toRequestBody(JSON_MEDIA)),
        )
    }

    override suspend fun snapshot(todoSeq: Long, manifestSeq: Long): SnapshotResponse =
        get(
            "/v1/sync/snapshot?todo_seq=${todoSeq.coerceAtLeast(0L)}&manifest_seq=${manifestSeq.coerceAtLeast(0L)}",
            SnapshotResponse.serializer(),
        )

    override suspend fun pullTodos(sinceSeq: Long, limit: Int): TodoPullResponse {
        val safeLimit = limit.coerceIn(1, SyncLimits.MAX_PULL_LIMIT)
        return get("/v1/sync/todos?since_seq=${sinceSeq.coerceAtLeast(0L)}&limit=$safeLimit", TodoPullResponse.serializer())
    }

    override suspend fun getManifest(): MobileManifest =
        get("/v1/sync/mobile-manifest", MobileManifest.serializer())

    override suspend fun deleteAllData(): OkResponse =
        send(OkResponse.serializer(), Request.Builder().url("$normalizedBaseUrl/v1/sync/data").delete())

    private suspend fun <T> get(path: String, deserializer: kotlinx.serialization.KSerializer<T>): T =
        send(deserializer, Request.Builder().url("$normalizedBaseUrl$path").get())

    private suspend fun <T> send(
        deserializer: kotlinx.serialization.KSerializer<T>,
        builder: Request.Builder,
    ): T = withContext(Dispatchers.IO) {
        // 未登录/无 token 在发网络请求之前直接失败（协议与测试契约：无 token 0 次网络请求）
        val token = tokenProvider()
        if (token.isNullOrBlank()) {
            throw SyncApiException(
                code = "unauthorized",
                message = "尚未登录或设备令牌不存在",
                kind = ErrorKind.UNAUTHORIZED,
                retryableOverride = false,
            )
        }

        val req = builder
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .header("x-maltese-platform", SyncLimits.PLATFORM)
            .header("x-maltese-app-version", BuildConfig.VERSION_NAME.ifBlank { SyncLimits.CLIENT_VERSION })
            .build()

        try {
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (raw.toByteArray(Charsets.UTF_8).size > SyncLimits.MAX_RESPONSE_BYTES) {
                    throw SyncApiException("response_too_large", "服务端响应超过 64KB 上限", httpStatus = resp.code, kind = ErrorKind.SERVER, retryableOverride = false)
                }
                if (resp.code in 301..399) {
                    throw SyncApiException("unexpected_redirect", "同步服务返回了重定向，已拒绝自动跟随（请确认直达地址）", httpStatus = resp.code, kind = ErrorKind.FORBIDDEN, retryableOverride = false)
                }
                if (!resp.isSuccessful) {
                    throw HttpErrorSupport.parseHttpError(resp.code, resp.headers, raw, HttpErrorSupport.Scene.SYNC)
                }
                try {
                    SyncJson.decodeFromString(deserializer, raw.ifBlank() { "{}" })
                } catch (e: SerializationException) {
                    throw SyncApiException("bad_response", "服务端响应格式异常", httpStatus = resp.code, kind = ErrorKind.SERVER, retryableOverride = false)
                }
            }
        } catch (e: UnknownServiceException) {
            throw SyncApiException(
                code = "cleartext_blocked",
                message = "明文 HTTP 被系统安全策略拦截，请使用 https:// 或内测白名单 http://119.91.31.134:8787",
                kind = ErrorKind.FORBIDDEN,
                retryableOverride = false,
            )
        } catch (e: IOException) {
            throw SyncApiException("network_error", "网络连接失败，请检查网络后重试", kind = ErrorKind.NETWORK, retryableOverride = true)
        }
    }

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(25, TimeUnit.SECONDS)
            // 禁止 OkHttp 自动跟随 301/302：防止公网明文白名单重定向或跨域重定向泄露 Authorization 头
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }
}
