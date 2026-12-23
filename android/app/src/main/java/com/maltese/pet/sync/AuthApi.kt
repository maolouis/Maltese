package com.maltese.pet.sync

import com.maltese.pet.BuildConfig

import java.io.IOException
import java.net.UnknownServiceException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** 与 relation-worker core.ts UUID_PATTERN / account-v2.ts 校验规则保持一致的纯 Kotlin 输入校验。 */
object AuthValidator {
    private val UUID_REGEX = Regex(
        "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        RegexOption.IGNORE_CASE,
    )

    fun validateAccountId(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "请输入账号 ID（UUID）"
        if (!UUID_REGEX.matches(trimmed)) return "账号 ID 格式不正确，应为 UUID（36 位）"
        return null
    }

    fun normalizeAccountId(raw: String): String = raw.trim().lowercase()

    fun validatePassword(password: String): String? {
        val len = password.length
        val utf8 = password.toByteArray(Charsets.UTF_8).size
        if (len < SyncLimits.PASSWORD_MIN_LENGTH || utf8 > SyncLimits.PASSWORD_MAX_UTF8_BYTES) {
            return "密码长度需为至少 ${SyncLimits.PASSWORD_MIN_LENGTH} 个字符且不超过 ${SyncLimits.PASSWORD_MAX_UTF8_BYTES} 字节"
        }
        return null
    }

    fun validateDeviceName(raw: String): String? {
        if (raw.isEmpty() || raw.length > SyncLimits.DEVICE_NAME_MAX_LENGTH ||
            raw.any { it.code < 32 || it.code == 127 }
        ) {
            return "设备名需为 1–${SyncLimits.DEVICE_NAME_MAX_LENGTH} 个字符且不含控制字符"
        }
        return null
    }

    /** 默认设备名：Maltese-Android，保证非空且 ≤32 字符。 */
    fun defaultDeviceName(): String = "Maltese-Android"

    fun suggestedDeviceName(model: String): String {
        val cleanModel = model.replace(Regex("[\\p{Cntrl}]"), "").trim().take(22)
        val name = if (cleanModel.isBlank()) defaultDeviceName() else "Maltese-$cleanModel"
        return name.take(SyncLimits.DEVICE_NAME_MAX_LENGTH)
    }
}

interface AuthApi {
    suspend fun login(accountId: String, deviceName: String, password: String): AuthLoginResponse
    suspend fun refresh(refreshToken: String): AuthRefreshResponse
    suspend fun revokeDevice(deviceId: String, deviceToken: String): Boolean
}

class HttpAuthApi(
    baseUrl: String,
    private val client: OkHttpClient = HttpSyncApi.defaultClient(),
    allowCleartextLoopback: Boolean = BuildConfig.ALLOW_CLEARTEXT_LOOPBACK,
) : AuthApi {

    private val normalizedBaseUrl: String = when (val check = EndpointPolicy.normalizeBaseUrl(baseUrl, allowCleartextLoopback)) {
        is EndpointCheck.Valid -> check.baseUrl
        is EndpointCheck.Invalid -> throw IllegalArgumentException(check.reason)
    }

    override suspend fun login(accountId: String, deviceName: String, password: String): AuthLoginResponse {
        AuthValidator.validateAccountId(accountId)?.let { throw SyncApiException("invalid_body", it, httpStatus = 400) }
        AuthValidator.validatePassword(password)?.let { throw SyncApiException("invalid_body", it, httpStatus = 400) }
        val cleanDeviceName = deviceName.trim().ifEmpty { AuthValidator.defaultDeviceName() }
        AuthValidator.validateDeviceName(cleanDeviceName)?.let { throw SyncApiException("invalid_body", it, httpStatus = 400) }

        val payload = AuthLoginRequest(
            accountId = AuthValidator.normalizeAccountId(accountId),
            deviceName = cleanDeviceName,
            password = password,
        )
        val body = SyncJson.encodeToString(AuthLoginRequest.serializer(), payload).toRequestBody(JSON_MEDIA)
        return execute(
            AuthLoginResponse.serializer(),
            Request.Builder()
                .url("$normalizedBaseUrl/v2/auth/login")
                .post(body),
            HttpErrorSupport.Scene.LOGIN,
        )
    }

    override suspend fun refresh(refreshToken: String): AuthRefreshResponse {
        require(refreshToken.isNotBlank()) { "refresh_token 不能为空" }
        val body = SyncJson.encodeToString(AuthRefreshRequest.serializer(), AuthRefreshRequest(refreshToken))
            .toRequestBody(JSON_MEDIA)
        return execute(
            AuthRefreshResponse.serializer(),
            Request.Builder()
                .url("$normalizedBaseUrl/v1/auth/refresh")
                .post(body),
            HttpErrorSupport.Scene.LOGIN,
        )
    }

    override suspend fun revokeDevice(deviceId: String, deviceToken: String): Boolean {
        if (deviceId.isBlank() || deviceToken.isBlank()) return false
        return try {
            val req = Request.Builder()
                .url("$normalizedBaseUrl/v1/devices/$deviceId")
                .header("Authorization", "Bearer $deviceToken")
                .header("Accept", "application/json")
                .delete().build()
            client.newCall(req).execute().use { resp ->
                // 200（{revoked:true} 或旧结构 {device:{revoked:...}}）与 404（已不存在）均视为吊销完成
                resp.code in 200..299 || resp.code == 404
            }
        } catch (_: IOException) {
            false
        }
    }

    private suspend fun <T> execute(
        deserializer: kotlinx.serialization.KSerializer<T>,
        builder: Request.Builder,
        scene: HttpErrorSupport.Scene,
    ): T = withContext(Dispatchers.IO) {
        val req = builder
            .header("Accept", "application/json")
            .header("x-maltese-platform", SyncLimits.PLATFORM)
            .header("x-maltese-app-version", SyncLimits.CLIENT_VERSION)
            .build()
        try {
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw HttpErrorSupport.parseHttpError(resp.code, resp.headers, raw, scene)
                }
                try {
                    SyncJson.decodeFromString(deserializer, raw)
                } catch (e: SerializationException) {
                    throw SyncApiException("bad_response", "服务端登录响应格式异常", httpStatus = resp.code)
                }
            }
        } catch (e: UnknownServiceException) {
            throw SyncApiException(
                code = "cleartext_blocked",
                message = "明文 HTTP 被系统安全策略拦截，请使用 https:// 或内测白名单 http://119.91.31.134:8787",
                httpStatus = null,
                kind = ErrorKind.FORBIDDEN,
                retryableOverride = false,
            )
        } catch (e: IOException) {
            throw SyncApiException("network_error", "网络连接失败，请检查网络后重试", httpStatus = null)
        }
    }

    private companion object {
        val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
