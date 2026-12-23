package com.maltese.pet.sync

import com.maltese.pet.chat.HttpChatRelayApi
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import okhttp3.Headers.Companion.toHeaders
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class EndpointAndHttpErrorTest {

    // ---------- 精确白名单 http://119.91.31.134:8787（debug/release 一致） ----------

    @Test
    fun exactWhitelistAllowedRegardlessOfCleartextLoopbackFlag() {
        val raw = "http://119.91.31.134:8787"
        for (flag in listOf(true, false)) {
            val check = EndpointPolicy.normalizeBaseUrl(raw, flag)
            assertTrue("expected Valid for $raw with flag=$flag but got $check", check is EndpointCheck.Valid)
            assertEquals(raw, (check as EndpointCheck.Valid).baseUrl)
        }
        // 默认参数 normalizeBaseUrl(raw) 下内测白名单同样必须放行
        assertTrue(EndpointPolicy.normalizeBaseUrl(raw, true) is EndpointCheck.Valid)
        assertTrue(EndpointPolicy.normalizeBaseUrl(raw, false) is EndpointCheck.Valid)
    }

    @Test
    fun lookalikeWhitelistAddressesAreAllRejectedEvenInDebug() {
        val bad = listOf(
            "http://119.91.31.134:80",
            "http://119.91.31.134",
            "http://119.91.31.134:8788",
            "https://119.91.31.134:8787",
            "http://119.91.31.134:8787/sync",
            
            "http://119.91.31.134.:8787",
            "http://user:pass@119.91.31.134:8787",
            "http://119.91.31.134:8787?x=1",
            "http://119.91.31.134:8787#frag",
            "http://10.0.0.5:8787",
            "http://192.168.1.20:8787",
            "http://localhost:8787",
            "http://[::1]:8787",
        )
        for (flag in listOf(true, false)) {
            for (url in bad) {
                // release 与 debug 非回环白名单外全部拒绝；回环仅在 flag=true 放行
                if (flag && (url == "http://localhost:8787")) continue
                val r = EndpointPolicy.normalizeBaseUrl(url, flag)
                assertTrue("Expected Invalid for $url (flag=$flag) but got $r", r is EndpointCheck.Invalid)
            }
        }
        // 根路径 / 与无路径等价，归一化为 http://119.91.31.134:8787（子路径已在上方验证全部 Invalid）
        for (flag in listOf(true, false)) {
            val rootSlash = EndpointPolicy.normalizeBaseUrl("http://119.91.31.134:8787/", flag)
            assertTrue(rootSlash is EndpointCheck.Valid)
            assertEquals("http://119.91.31.134:8787", (rootSlash as EndpointCheck.Valid).baseUrl)
        }
        // localhost/127.0.0.1/10.0.2.2 在 release(flag=false) 也必须拒绝
        for (loop in listOf("http://127.0.0.1:8787", "http://localhost:8787", "http://10.0.2.2:8787")) {
            assertTrue(EndpointPolicy.normalizeBaseUrl(loop, false) is EndpointCheck.Invalid)
        }
    }

    @Test
    fun constructorsRejectInvalidBaseUrlD13() {
        val invalids = listOf(
            "http://119.91.31.134:8788",
            "http://119.91.31.134",
            "http://example.com:8787",
            "not a url",
            "",
        )
        for (u in invalids) {
            try {
                HttpSyncApi(baseUrl = u, tokenProvider = { "t" }, allowCleartextLoopback = true)
                fail("HttpSyncApi should reject $u")
            } catch (_: IllegalArgumentException) {
            }
            try {
                HttpAuthApi(baseUrl = u, allowCleartextLoopback = true)
                fail("HttpAuthApi should reject $u")
            } catch (_: IllegalArgumentException) {
            }
            try {
                HttpChatRelayApi(baseUrl = u, tokenProvider = { "t" }, allowCleartextLoopback = true)
                fail("HttpChatRelayApi should reject $u")
            } catch (_: IllegalArgumentException) {
            }
        }
        // release 标志下回环 http 构造也必须拒绝
        try {
            HttpSyncApi(baseUrl = "http://127.0.0.1:8787", tokenProvider = { "t" }, allowCleartextLoopback = false)
            fail("HttpSyncApi must reject loopback http when allowCleartextLoopback=false")
        } catch (_: IllegalArgumentException) {
        }
    }

    // ---------- QA D2 错误码表完整映射 ----------

    private fun parse(code: Int, body: String, vararg headers: Pair<String, String>) =
        HttpErrorSupport.parseHttpError(code, headers.toMap().toHeaders(), body, HttpErrorSupport.Scene.SYNC)

    @Test
    fun forbiddenAndNotFoundAreDistinguishedAndNonRetryable() {
        val f = parse(403, """{"error":{"code":"forbidden","message":"no"}}""")
        assertEquals("forbidden", f.code)
        assertEquals(ErrorKind.FORBIDDEN, f.kind)
        assertFalse(f.retryable)
        assertEquals(403, f.httpStatus)
        assertTrue(f.message!!.contains("端点/权限配置错误"))

        val nf = parse(404, """{"error":{"code":"not_found","message":"route missing"}}""")
        assertEquals("not_found", nf.code)
        assertEquals(ErrorKind.NOT_FOUND, nf.kind)
        assertFalse(nf.retryable)
        assertNotEqualsMessage("目标设备不存在或已被撤销", nf.message)

        val dn = parse(404, """{"error":{"code":"device_not_found","message":"device"}}""")
        assertEquals("device_not_found", dn.code)
        assertEquals(ErrorKind.NOT_FOUND, dn.kind)
        assertFalse(dn.retryable)
        assertEquals("目标设备不存在或已被撤销", dn.message)

        // 服务端未给 code 字段时也按 HTTP 状态兜底分类
        val bare404 = parse(404, "")
        assertEquals("not_found", bare404.code)
        assertFalse(bare404.retryable)
    }

    private fun assertNotEqualsMessage(expectedDifferent: String, actual: String?) {
        assertTrue(actual != expectedDifferent)
    }

    @Test
    fun payloadTooLargeIsNonRetryableAndTriggersSplit() {
        val e = parse(413, """{"error":{"code":"payload_too_large","message":"too big"}}""")
        assertEquals("payload_too_large", e.code)
        assertEquals(ErrorKind.PAYLOAD_TOO_LARGE, e.kind)
        assertFalse(e.retryable)
        // SyncEngine 会把它当作可二分条件，而不会因为 retryable=false 直接当死错误
    }

    @Test
    fun rateLimit429ReadsBodyRetryAfterHeaderAndRequestIdWithoutNullInText() {
        val bodyErr = parse(
            429,
            """{"error":{"code":"rate_limited","message":"slow down","retry_after_seconds":45}}""",
            "x-request-id" to "req-123",
        )
        assertEquals("rate_limited", bodyErr.code)
        assertEquals(ErrorKind.RATE_LIMITED, bodyErr.kind)
        assertFalse(bodyErr.retryable)
        assertEquals(45, bodyErr.retryAfterSeconds)
        assertEquals(45, bodyErr.retryAfter)
        assertEquals("req-123", bodyErr.requestId)
        assertTrue(bodyErr.message!!.contains("45"))
        assertFalse(bodyErr.message!!.contains("null"))

        val headerErr = parse(
            429,
            """{"error":{"code":"ip_rate_limited","message":"ip blocked"}}""",
            "Retry-After" to "120",
            "x-request-id" to "req-429-h",
        )
        assertEquals(120, headerErr.retryAfterSeconds)
        assertEquals("req-429-h", headerErr.requestId)
        assertTrue(headerErr.message!!.contains("120"))
        assertFalse(headerErr.message!!.contains("null"))

        val noRetryAfter = parse(429, """{"error":{"code":"rate_limited"}}""")
        assertNull(noRetryAfter.retryAfterSeconds)
        assertFalse(noRetryAfter.message!!.contains("null"))
        assertFalse(noRetryAfter.retryable)
    }

    @Test
    fun syncDisabledAndAccountsDisabledAreNeverRetryableWhile503UnavailableIsRetryable() {
        val sd = parse(503, """{"error":{"code":"sync_disabled","message":"maintenance"}}""")
        assertEquals("sync_disabled", sd.code)
        assertEquals(ErrorKind.SYNC_DISABLED, sd.kind)
        assertFalse(sd.retryable)
        assertEquals("云端同步暂为维护关闭", sd.message)

        val ad = parse(503, """{"error":{"code":"accounts_disabled","message":"disabled"}}""")
        assertEquals("accounts_disabled", ad.code)
        assertEquals(ErrorKind.SYNC_DISABLED, ad.kind)
        assertFalse(ad.retryable)
        assertEquals("账号服务暂未开放", ad.message)

        val unavail = parse(503, """{"error":{"code":"unavailable","message":"try later"}}""")
        assertEquals("unavailable", unavail.code)
        assertTrue(unavail.retryable)

        // HTTP 503 无 body code 兜底 server_error 可重试
        val fallback503 = parse(503, "")
        assertEquals("server_error", fallback503.code)
        assertTrue(fallback503.retryable)
    }

    @Test
    fun mockWebServerHttpErrorHeadersAndLocalPushGuards() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString()
            val api = HttpSyncApi(baseUrl = baseUrl, tokenProvider = { "tok-1" })

            // 1. 真实 HTTP 429：验证从响应头解析 Retry-After 与 x-request-id
            server.enqueue(
                MockResponse().setResponseCode(429)
                    .setHeader("Content-Type", "application/json")
                    .setHeader("Retry-After", "37")
                    .setHeader("x-request-id", "srv-req-77")
                    .setBody("""{"error":{"code":"rate_limited","message":"slow"}}"""),
            )
            try {
                api.pullTodos(sinceSeq = 1L)
                fail("expected 429 SyncApiException")
            } catch (e: SyncApiException) {
                assertEquals(429, e.httpStatus)
                assertEquals(37, e.retryAfterSeconds)
                assertEquals("srv-req-77", e.requestId)
                assertFalse(e.retryable)
                assertFalse(e.message!!.contains("null"))
            }
            val req1 = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("/v1/sync/todos?since_seq=1&limit=200", req1.path)
            assertEquals("Bearer tok-1", req1.getHeader("Authorization"))

            // 2. 20 条 500 汉字标题：本地预检 16KB 硬上限直接抛 payload_too_large，绝不发请求（NEW 12KB 分包前守卫）
            val bigOps = (1..20).map { i ->
                PushOp(
                    opId = "op-big-$i",
                    item = TodoItem(id = "t-$i", title = "测".repeat(500), updatedAtMs = 1000L + i, createdAt = 1000L + i),
                )
            }
            try {
                api.push(bigOps)
                fail("expected local payload_too_large")
            } catch (e: SyncApiException) {
                assertEquals("payload_too_large", e.code)
                assertFalse(e.retryable)
            }
            assertEquals("本地 16KB 超限必须在网络前拦截（server.requestCount 不再增加）", 1, server.requestCount)

            // 3. 21 条本地条数超限同样在网络前拒绝
            val tooManyOps = (1..21).map { PushOp(opId = "op-$it", item = TodoItem(id = "t-$it", title = "ok")) }
            try {
                api.push(tooManyOps)
                fail("expected local count limit rejection")
            } catch (e: SyncApiException) {
                assertEquals("invalid_body", e.code)
            }
            assertEquals(1, server.requestCount)

            // 4. 无 token 时同步请求在网络前拒绝
            val noTokenApi = HttpSyncApi(baseUrl = baseUrl, tokenProvider = { null })
            try {
                noTokenApi.pullTodos(0L)
                fail("expected no-token rejection")
            } catch (e: SyncApiException) {
                assertEquals("unauthorized", e.code)
            }
            assertEquals(1, server.requestCount)

            // 5. 302 重定向不自动跟随，直接报错且不泄漏 token 到新地址
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "http://evil.example.com/steal"))
            try {
                api.pullTodos(0L)
                fail("expected redirect rejection")
            } catch (e: SyncApiException) {
                assertEquals("unexpected_redirect", e.code)
                assertFalse(e.retryable)
            }
            assertEquals(2, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun httpChatRelayApiUsesFrozenRoutesAndPcOfflineMapping() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val api = HttpChatRelayApi(
                baseUrl = server.url("/").toString(),
                tokenProvider = { "chat-token" },
            )
            server.enqueue(
                MockResponse().setResponseCode(200)
                    .setBody("""{"ok":true,"id":"m-1","pc_online":true}"""),
            )
            val sendResp = api.send("你好小狗", "client-uuid-1")
            assertTrue(sendResp.ok)
            assertEquals("m-1", sendResp.id)
            assertTrue(sendResp.pcOnline)
            val req1 = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("/v1/chat-relay/send", req1.path)
            assertEquals("POST", req1.method)
            assertEquals("Bearer chat-token", req1.getHeader("Authorization"))
            val sentBody = req1.body.readUtf8()
            assertTrue(sentBody.contains("\"text\":\"你好小狗\""))
            assertTrue(sentBody.contains("\"client_msg_id\":\"client-uuid-1\""))
            // 请求绝不包含任何 APP_SECRET 或内部路由字段
            assertFalse(sentBody.lowercase().contains("app_secret"))
            assertFalse(sentBody.contains("secret", ignoreCase = true))

            server.enqueue(
                MockResponse().setResponseCode(200)
                    .setBody("""{"pc_online":true,"server_time_ms":1700000000000,"messages":[{"id":"m-2","role":"assistant","text":"汪！","created_at_ms":1700000000100,"done":true}]}"""),
            )
            val pollResp = api.poll("m-1")
            assertTrue(pollResp.pcOnline)
            assertEquals(1, pollResp.messages.size)
            assertEquals("汪！", pollResp.messages[0].text)
            val req2 = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("GET", req2.method)
            assertEquals("/v1/chat-relay/poll?since_id=m-1", req2.path)
            assertEquals("Bearer chat-token", req2.getHeader("Authorization"))

            // PC 离线 409 与 503 code=pc_offline 都映射为「电脑不在线，无法回复」
            for (statusCode in listOf(409, 503)) {
                server.enqueue(
                    MockResponse().setResponseCode(statusCode)
                        .setBody("""{"error":{"code":"pc_offline","message":"offline"}}"""),
                )
                try {
                    api.send("在吗", "client-uuid-$statusCode")
                    fail("expected pc_offline exception for HTTP $statusCode")
                } catch (e: SyncApiException) {
                    assertEquals("pc_offline", e.code)
                    assertEquals("电脑不在线，无法回复", e.message)
                    assertFalse(e.retryable)
                }
            }

            // 404 聊天中继未上线文案（与 sync 404 区分）
            server.enqueue(
                MockResponse().setResponseCode(404).setBody("""{"error":{"code":"not_found"}}"""),
            )
            try {
                api.poll(null)
                fail("expected 404")
            } catch (e: SyncApiException) {
                assertEquals("电脑端聊天中继接口未上线或未开通（HTTP 404）", e.message)
            }

            // 纯内存契约结构检查：ChatSessionStore 不持有任何 Android Context / 文件 / DataStore 字段
            val storeFields = com.maltese.pet.chat.ChatSessionStore::class.java.declaredFields.map { it.type.name }
            assertTrue(storeFields.none { it.startsWith("android.") || it.contains("DataStore") || it == "java.io.File" })
        } finally {
            server.shutdown()
        }
    }
}
