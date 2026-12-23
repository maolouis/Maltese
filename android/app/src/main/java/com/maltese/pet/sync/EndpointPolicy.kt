package com.maltese.pet.sync

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

sealed interface EndpointCheck {
    data class Valid(val baseUrl: String) : EndpointCheck
    data class Invalid(val reason: String) : EndpointCheck
}

/**
 * 同步服务地址安全校验（对应协议「传输」一节与内测白名单）：
 * - 内测精确白名单：只允许 `http://119.91.31.134:8787`
 *   （scheme=http、host 精确等于 119.91.31.134、port=8787、根路径 `/`、无 userinfo/query/fragment），
 *   在 debug 与 release 构建均允许；该 IP 的其它端口/scheme/路径一律拒绝，白名单不扩张。
 * - 其它地址的非回环访问只允许 `https://`（TLS 1.2+）；
 * - 仅调试构建（allowCleartextLoopback=true）额外允许回环/模拟器宿主地址的 http://
 *   （`127.0.0.1` / `localhost` / `10.0.2.2`，不含 `::1`），与 debug network_security_config 一致。
 */
object EndpointPolicy {

    val LOOPBACK_HOSTS: Set<String> = setOf("127.0.0.1", "localhost", "10.0.2.2")

    const val INTERNAL_TEST_HOST = "119.91.31.134"
    const val INTERNAL_TEST_PORT = 8787
    const val INTERNAL_TEST_HTTP_BASE_URL = "http://119.91.31.134:8787"
    const val INTERNAL_TEST_ORIGIN = "http://119.91.31.134:8787"

    fun normalizeBaseUrl(raw: String, allowCleartextLoopback: Boolean): EndpointCheck {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return EndpointCheck.Invalid("同步服务地址不能为空")
        val url = trimmed.toHttpUrlOrNull()
            ?: return EndpointCheck.Invalid("地址格式不合法，请输入完整地址（如 https://sync.example.com 或 http://119.91.31.134:8787）")
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) {
            return EndpointCheck.Invalid("地址不能包含用户名或密码")
        }
        if (!url.query.isNullOrEmpty() || !url.fragment.isNullOrEmpty()) {
            return EndpointCheck.Invalid("地址不能包含查询参数或片段")
        }

        val scheme = url.scheme.lowercase()
        // host 大小写归一化（OkHttp host 已小写），但不接受末尾多一个点的变形（119.91.31.134.）
        val host = url.host.lowercase()
        val isRootPath = url.encodedPath.isEmpty() || url.encodedPath == "/"

        // 1) 内测白名单 IP：无论 scheme 或端口是什么，只要指向 119.91.31.134 就必须精确匹配 http://119.91.31.134:8787
        if (host == INTERNAL_TEST_HOST) {
            val valid = scheme == "http" && url.port == INTERNAL_TEST_PORT && isRootPath
            return if (valid) {
                EndpointCheck.Valid(INTERNAL_TEST_HTTP_BASE_URL)
            } else {
                EndpointCheck.Invalid("内测地址仅允许精确 http://119.91.31.134:8787（端口必须 8787，不支持 https、其它端口或子路径）")
            }
        }

        // 2) 其它地址：非回环仅允许 https://；http:// 仅允许调试构建的回环地址
        when (scheme) {
            "https" -> Unit
            "http" -> {
                if (host !in LOOPBACK_HOSTS) {
                    return EndpointCheck.Invalid("http:// 仅允许内测白名单 http://119.91.31.134:8787；其它公网/局域网地址必须使用 https://")
                }
                if (!allowCleartextLoopback) {
                    return EndpointCheck.Invalid("正式构建仅允许 https:// 或内测白名单 http://119.91.31.134:8787")
                }
            }
            else -> return EndpointCheck.Invalid("仅支持 https:// 同步地址（内测例外：http://119.91.31.134:8787）")
        }
        val normalized = url.newBuilder().query(null).fragment(null).build().toString().trimEnd('/')
        return EndpointCheck.Valid(normalized)
    }

    fun isLoopback(host: String): Boolean = host.lowercase() in LOOPBACK_HOSTS
}
