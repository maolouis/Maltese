package com.maltese.pet.sync

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

sealed interface EndpointCheck {
    data class Valid(val baseUrl: String) : EndpointCheck
    data class Invalid(val reason: String) : EndpointCheck
}

/**
 * 同步服务地址安全校验（对应协议「传输」一节）：
 * - 非回环地址只允许 https://；
 * - 只有调试构建（allowCleartextLoopback=true）才允许回环/模拟器宿主地址的 http://（与 debug
 *   network_security_config 的白名单保持一致：127.0.0.1 / localhost / 10.0.2.2）；
 * - 拒绝内嵌用户名/密码、查询参数与片段，避免地址拼接注入。
 */
object EndpointPolicy {

    val LOOPBACK_HOSTS: Set<String> = setOf("127.0.0.1", "localhost", "10.0.2.2")

    fun normalizeBaseUrl(raw: String, allowCleartextLoopback: Boolean): EndpointCheck {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return EndpointCheck.Invalid("同步服务地址不能为空")
        val url = trimmed.toHttpUrlOrNull()
            ?: return EndpointCheck.Invalid("地址格式不合法，请输入完整地址（如 https://sync.example.com）")
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) {
            return EndpointCheck.Invalid("地址不能包含用户名或密码")
        }
        if (!url.query.isNullOrEmpty() || !url.fragment.isNullOrEmpty()) {
            return EndpointCheck.Invalid("地址不能包含查询参数或片段")
        }
        val scheme = url.scheme.lowercase()
        val host = url.host.lowercase()
        when (scheme) {
            "https" -> Unit
            "http" -> {
                if (!allowCleartextLoopback) return EndpointCheck.Invalid("正式构建仅允许 https:// 同步地址")
                if (host !in LOOPBACK_HOSTS) {
                    return EndpointCheck.Invalid("仅回环地址（127.0.0.1 / localhost / 10.0.2.2）允许调试期 http://")
                }
            }
            else -> return EndpointCheck.Invalid("仅支持 https:// 同步地址")
        }
        val normalized = url.newBuilder().query(null).fragment(null).build().toString().trimEnd('/')
        return EndpointCheck.Valid(normalized)
    }

    fun isLoopback(host: String): Boolean = host.lowercase() in LOOPBACK_HOSTS
}