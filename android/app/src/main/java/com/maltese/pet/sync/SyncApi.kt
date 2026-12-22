package com.maltese.pet.sync

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class SyncApiException(
    val code: String,
    message: String,
    val retryAfterSeconds: Int? = null,
    val requestId: String? = null,
    val httpStatus: Int? = null,
) : Exception(message) {
    /** 网络错误或 5xx 可重试；400/401/413 等需要用户处理或重新登录，不重试。 */
    val retryable: Boolean
        get() = code == "network_error" || (httpStatus ?: 0) >= 500
}

/** 同步协议客户端接口（对应 relation-worker 计划中的 /v1/sync/ 路由，契约见 docs/android-todo-sync-protocol.md）。 */
interface SyncApi {
    suspend fun snapshot(todoSeq: Long, manifestSeq: Long): SnapshotResponse
    suspend fun pullTodos(sinceSeq: Long, limit: Int = SyncLimits.MAX_PULL_LIMIT): TodoPullResponse
    suspend fun push(ops: List<PushOp>): PushResponse
    suspend fun fetchManifest(): MobileManifest
    suspend fun clearCloudData()
}

/**
 * 基于 OkHttp 的同步客户端。
 * 鉴权：Authorization: Bearer <device_token>；平台与版本通过 x-maltese-platform / x-maltese-app-version 声明。
 * 仅接受已通过 EndpointPolicy 校验的 baseUrl（https，或调试构建下的回环 http）。
 */
class HttpSyncApi(
    baseUrl: String,
    private val tokenProvider: () -> String?,
    private val client: OkHttpClient = defaultClient(),
) : SyncApi {

    private val baseUrl: String = baseUrl.trimEnd('/')

    override suspend fun snapshot(todoSeq: Long, manifestSeq: Long): SnapshotResponse =
        request("GET", "/v1/sync/snapshot?todo_seq=$todoSeq&manifest_seq=$manifestSeq", null, SnapshotResponse.serializer())

    override suspend fun pullTodos(sinceSeq: Long, limit: Int): TodoPullResponse {
        val safeLimit = limit.coerceIn(1, SyncLimits.MAX_PULL_LIMIT)
        return request("GET", "/v1/sync/todos?since_seq=$sinceSeq&limit=$safeLimit", null, TodoPullResponse.serializer())
    }

    override suspend fun push(ops: List<PushOp>): PushResponse {
        if (ops.isEmpty()) throw SyncApiException("invalid_body", "没有待推送的变更")
        if (ops.size > SyncLimits.MAX_PUSH_OPS) {
            throw SyncApiException("invalid_body", "单批最多 ${SyncLimits.MAX_PUSH_OPS} 条变更")
        }
        for (op in ops) {
            TodoMerge.validateTitle(op.item.title)?.let { reason ->
                throw SyncApiException("invalid_body", reason)
            }
        }
        val payload = SyncJson.encodeToString(PushRequest.serializer(), PushRequest(ops))
        if (payload.toByteArray(Charsets.UTF_8).size > SyncLimits.MAX_PUSH_BODY_BYTES) {
            throw SyncApiException("payload_too_large", "单批同步数据超过 16KB 上限")
        }
        return request("POST", "/v1/sync/todos/push", payload, PushResponse.serializer())
    }

    override suspend fun fetchManifest(): MobileManifest =
        request("GET", "/v1/sync/mobile-manifest", null, MobileManifest.serializer())

    override suspend fun clearCloudData() {
        request("DELETE", "/v1/sync/data", null, OkResponse.serializer())
    }

    private suspend fun <T> request(
        method: String,
        pathAndQuery: String,
        body: String?,
        serializer: KSerializer<T>,
    ): T = withContext(Dispatchers.IO) {
        val token = tokenProvider()?.takeIf { it.isNotBlank() }
            ?: throw SyncApiException("unauthorized", "尚未登录或设备令牌缺失")
        val builder = Request.Builder()
            .url(baseUrl + pathAndQuery)
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/json")
            .header("x-maltese-platform", SyncLimits.PLATFORM)
            .header("x-maltese-app-version", SyncLimits.CLIENT_VERSION)
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> builder.delete()
            "POST" -> builder.post((body ?: "").toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> builder.put((body ?: "").toRequestBody(JSON_MEDIA_TYPE))
            else -> throw IllegalArgumentException("unsupported method: $method")
        }
        val response = try {
            client.newCall(builder.build()).execute()
        } catch (e: IOException) {
            throw SyncApiException("network_error", "无法连接同步服务（${e.message ?: "网络异常"}）")
        }
        response.use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw parseHttpError(resp.code, text)
            try {
                SyncJson.decodeFromString(serializer, text)
            } catch (e: Exception) {
                throw SyncApiException("bad_response", "服务端响应格式异常", httpStatus = resp.code)
            }
        }
    }

    private fun parseHttpError(httpCode: Int, body: String): SyncApiException {
        val envelope = runCatching { SyncJson.decodeFromString(ErrorEnvelope.serializer(), body) }.getOrNull()
        val error = envelope?.error
        val code = error?.code ?: when (httpCode) {
            400 -> "invalid_body"
            401 -> "unauthorized"
            413 -> "payload_too_large"
            429 -> "rate_limited"
            else -> "server_error"
        }
        val retryAfter = error?.retryAfter
        val message = when (code) {
            "unauthorized" -> "登录已失效，请重新登录"
            "rate_limited" -> if (retryAfter != null) "请求过于频繁，请 $retryAfter 秒后重试" else "请求过于频繁，请稍后重试"
            "invalid_body" -> "同步数据格式不合法"
            "payload_too_large" -> "单批同步数据过大"
            "server_error" -> if (error?.requestId != null) "同步服务暂时不可用（request_id: ${error.requestId}）" else "同步服务暂时不可用"
            else -> error?.message?.takeIf { it.isNotBlank() } ?: "同步请求失败（HTTP $httpCode）"
        }
        return SyncApiException(code, message, retryAfter, error?.requestId, httpCode)
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(25, TimeUnit.SECONDS)
            .build()
    }
}