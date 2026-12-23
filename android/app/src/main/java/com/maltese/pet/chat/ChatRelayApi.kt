package com.maltese.pet.chat

import com.maltese.pet.BuildConfig
import com.maltese.pet.sync.EndpointCheck
import com.maltese.pet.sync.EndpointPolicy
import com.maltese.pet.sync.ErrorKind
import com.maltese.pet.sync.HttpErrorSupport
import com.maltese.pet.sync.HttpSyncApi
import com.maltese.pet.sync.SyncApiException
import com.maltese.pet.sync.SyncJson
import com.maltese.pet.sync.SyncLimits
import java.io.IOException
import java.net.URLEncoder
import java.net.UnknownServiceException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

interface ChatRelayApi {
    // 模式 1（协调者冻结契约）
    suspend fun send(text: String, clientMsgId: String): ChatSendResponse
    suspend fun poll(sinceId: String?): ChatPollResponse

    // 模式 2（Track 1 实际 `/v1/chat-relay/messages` 契约；默认实现供简化 Fake 直接继承）
    suspend fun createSessionMessage(text: String, requestId: String): ChatSessionStatusResponse =
        throw UnsupportedOperationException("createSessionMessage not implemented")

    suspend fun getSessionMessage(requestId: String): ChatSessionStatusResponse =
        throw UnsupportedOperationException("getSessionMessage not implemented")

    suspend fun ackSessionMessage(requestId: String): Boolean = false
}

/**
 * 路线 A 聊天中继 HTTP 客户端（Bearer `device_token` 鉴权，绝不内置 APP_SECRET、绝不调 `/internal/` 内部接口）。
 */
class HttpChatRelayApi(
    baseUrl: String,
    private val tokenProvider: () -> String?,
    private val client: OkHttpClient = defaultChatClient(),
    allowCleartextLoopback: Boolean = BuildConfig.ALLOW_CLEARTEXT_LOOPBACK,
) : ChatRelayApi {

    private val normalizedBaseUrl: String = when (val check = EndpointPolicy.normalizeBaseUrl(baseUrl, allowCleartextLoopback)) {
        is EndpointCheck.Valid -> check.baseUrl
        is EndpointCheck.Invalid -> throw IllegalArgumentException(check.reason)
    }

    override suspend fun send(text: String, clientMsgId: String): ChatSendResponse {
        ChatLogic.validateOutgoingText(text)?.let {
            throw SyncApiException("invalid_body", it, kind = ErrorKind.INVALID_ARGUMENT, retryableOverride = false)
        }
        require(clientMsgId.isNotBlank()) { "client_msg_id must not be blank" }
        val body = SyncJson.encodeToString(ChatSendRequest(text.trim(), clientMsgId))
            .toRequestBody(JSON_MEDIA)
        return execute(
            ChatSendResponse.serializer(),
            Request.Builder().url("$normalizedBaseUrl/v1/chat-relay/send").post(body),
        )
    }

    override suspend fun poll(sinceId: String?): ChatPollResponse {
        val suffix = if (!sinceId.isNullOrBlank()) "?since_id=${URLEncoder.encode(sinceId, "UTF-8")}" else ""
        return execute(
            ChatPollResponse.serializer(),
            Request.Builder().url("$normalizedBaseUrl/v1/chat-relay/poll$suffix").get(),
        )
    }

    override suspend fun createSessionMessage(text: String, requestId: String): ChatSessionStatusResponse {
        ChatLogic.validateOutgoingText(text)?.let {
            throw SyncApiException("invalid_body", it, kind = ErrorKind.INVALID_ARGUMENT, retryableOverride = false)
        }
        require(requestId.isNotBlank()) { "request_id must not be blank" }
        val body = SyncJson.encodeToString(ChatSessionCreateRequest(text = text.trim(), requestId = requestId))
            .toRequestBody(JSON_MEDIA)
        return execute(
            ChatSessionStatusResponse.serializer(),
            Request.Builder().url("$normalizedBaseUrl/v1/chat-relay/messages").post(body),
        )
    }

    override suspend fun getSessionMessage(requestId: String): ChatSessionStatusResponse {
        val safeId = URLEncoder.encode(requestId, "UTF-8")
        return execute(
            ChatSessionStatusResponse.serializer(),
            Request.Builder().url("$normalizedBaseUrl/v1/chat-relay/messages/$safeId").get(),
        )
    }

    override suspend fun ackSessionMessage(requestId: String): Boolean {
        val safeId = URLEncoder.encode(requestId, "UTF-8")
        val url = "$normalizedBaseUrl/v1/chat-relay/messages/$safeId/ack"
        return withContext(Dispatchers.IO) {
            val token = tokenProvider()
            if (token.isNullOrBlank()) return@withContext false
            try {
                val req = Request.Builder()
                    .url(url)
                    .header("Authorization", "Bearer $token")
                    .header("Accept", "application/json")
                    .post("{}".toRequestBody(JSON_MEDIA))
                    .build()
                client.newCall(req).execute().use { resp ->
                    // Track 1 ack 返回 `{ ok: true, deleted: true, request_id }`；404（已被内存淘汰）也视为已释放
                    resp.code in 200..299 || resp.code == 404
                }
            } catch (_: Exception) {
                false
            }
        }
    }

    private suspend fun <T> execute(
        deserializer: KSerializer<T>,
        builder: Request.Builder,
    ): T = withContext(Dispatchers.IO) {
        val token = tokenProvider()
        if (token.isNullOrBlank()) {
            throw SyncApiException("unauthorized", "请先登录后再使用聊天", kind = ErrorKind.UNAUTHORIZED, retryableOverride = false)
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
                if (resp.code in 301..399) {
                    throw SyncApiException("unexpected_redirect", "聊天服务返回了重定向，已拒绝自动跟随", httpStatus = resp.code, kind = ErrorKind.FORBIDDEN, retryableOverride = false)
                }
                if (!resp.isSuccessful) {
                    throw HttpErrorSupport.parseHttpError(resp.code, resp.headers, raw, HttpErrorSupport.Scene.CHAT)
                }
                try {
                    SyncJson.decodeFromString(deserializer, raw.ifBlank() { "{}" })
                } catch (_: SerializationException) {
                    throw SyncApiException("bad_response", "聊天服务响应格式异常", httpStatus = resp.code, kind = ErrorKind.SERVER, retryableOverride = false)
                }
            }
        } catch (e: UnknownServiceException) {
            throw SyncApiException("cleartext_blocked", "明文 HTTP 被系统安全策略拦截，请使用内测白名单地址或 https://", kind = ErrorKind.FORBIDDEN, retryableOverride = false)
        } catch (e: IOException) {
            throw SyncApiException("network_error", "网络连接失败，请检查网络后重试", kind = ErrorKind.NETWORK, retryableOverride = true)
        }
    }

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultChatClient(): OkHttpClient = HttpSyncApi.defaultClient().newBuilder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .callTimeout(10, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }
}