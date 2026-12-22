package com.maltese.pet.sync

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class HttpSyncApiTest {

    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
    }

    private fun api(token: String? = "dev-token") = HttpSyncApi(
        baseUrl = server.url("/").toString(),
        tokenProvider = { token },
    )

    @Test
    fun snapshot_sendsAuthAndPlatformHeaders_andParsesResponse() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody(
                    """{"server_time_ms":1000,"todo_seq":5,"todo_has_more":false,"todos":[{"id":"a","title":"待办A","updated_at_ms":10,"server_seq":5}],"mobile_manifest":{"seq":2,"updated_at_ms":20,"entries":[{"id":"todo","name":"待办","kind":"builtin","route":"todo"}]}}""",
                ),
        )
        val resp = api().snapshot(todoSeq = 3, manifestSeq = 1)
        assertEquals(5L, resp.todoSeq)
        assertEquals("待办A", resp.todos[0].title)
        assertEquals(2L, resp.mobileManifest.seq)

        val req = server.takeRequest()
        assertEquals("GET", req.method)
        assertEquals("/v1/sync/snapshot?todo_seq=3&manifest_seq=1", req.path)
        assertEquals("Bearer dev-token", req.getHeader("Authorization"))
        assertEquals("android", req.getHeader("x-maltese-platform"))
        assertEquals(SyncLimits.CLIENT_VERSION, req.getHeader("x-maltese-app-version"))
    }

    @Test
    fun push_postsJsonOps_andParsesAppliedResult() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody(
                    """{"server_time_ms":2000,"todo_seq":9,"results":[{"op_id":"op-1","status":"applied","item":{"id":"android-1","title":"买牛奶","updated_at_ms":100,"server_seq":9}}]}""",
                ),
        )
        val item = TodoItem(id = "android-1", title = "买牛奶", createdAt = 50L, updatedAtMs = 100L)
        val resp = api().push(listOf(PushOp("op-1", item)))
        assertEquals("applied", resp.results[0].status)
        assertEquals(9L, resp.results[0].item?.serverSeq)

        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/sync/todos/push", req.path)
        val body = req.body.readUtf8()
        assertTrue(body.contains("\"op_id\":\"op-1\""))
        assertTrue(body.contains("\"updated_at_ms\":100"))
    }

    @Test
    fun push_rejectsOversizedBatchOrBodyLocally() = runTest {
        val tooMany = (1..21).map { PushOp("op-$it", TodoItem(id = "t$it", title = "x", updatedAtMs = 1)) }
        val e1 = runCatching { api().push(tooMany) }.exceptionOrNull()
        assertTrue(e1 is SyncApiException)
        assertEquals("invalid_body", (e1 as SyncApiException).code)

        // 20 条 × 500 个中文字符（每字 3 字节 UTF-8）→ 超过 16KB 上限
        val hugeTitle = "汉".repeat(SyncLimits.MAX_TITLE_LENGTH)
        val tooBig = (1..20).map { PushOp("op-$it", TodoItem(id = "t$it", title = hugeTitle, updatedAtMs = 1)) }
        val e2 = runCatching { api().push(tooBig) }.exceptionOrNull()
        assertTrue(e2 is SyncApiException)
        assertEquals("payload_too_large", (e2 as SyncApiException).code)

        assertEquals(0, server.requestCount)
    }

    @Test
    fun unauthorized_mapsToReadableErrorWithoutRetry() = runTest {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"unauthorized","message":"bad token"}}"""))
        val e = runCatching { api().snapshot(0, 0) }.exceptionOrNull() as SyncApiException
        assertEquals("unauthorized", e.code)
        assertEquals("登录已失效，请重新登录", e.message)
        assertFalse(e.retryable)
        assertEquals(401, e.httpStatus)
    }

    @Test
    fun rateLimited_exposesRetryAfter() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(429).setBody("""{"error":{"code":"rate_limited","message":"slow down","retry_after":30}}"""),
        )
        val e = runCatching { api().snapshot(0, 0) }.exceptionOrNull() as SyncApiException
        assertEquals("rate_limited", e.code)
        assertEquals(30, e.retryAfterSeconds)
        assertEquals("请求过于频繁，请 30 秒后重试", e.message)
        assertFalse(e.retryable)
    }

    @Test
    fun missingToken_failsBeforeNetwork() = runTest {
        val e = runCatching { api(token = null).snapshot(0, 0) }.exceptionOrNull() as SyncApiException
        assertEquals("unauthorized", e.code)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun serverError_isRetryable() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(503)
                .setBody("""{"error":{"code":"unavailable","message":"try later","request_id":"req-1"}}"""),
        )
        val e = runCatching { api().snapshot(0, 0) }.exceptionOrNull() as SyncApiException
        assertEquals(503, e.httpStatus)
        assertTrue(e.retryable)
    }

    @Test
    fun networkError_isRetryable() = runTest {
        server.shutdown()
        val e = runCatching { api().snapshot(0, 0) }.exceptionOrNull() as SyncApiException
        assertEquals("network_error", e.code)
        assertTrue(e.retryable)
    }

    @Test
    fun pullTodos_buildsBoundedQuery() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"server_time_ms":1,"items":[],"next_seq":4,"has_more":false,"reset_required":false}"""))
        val resp = api().pullTodos(sinceSeq = 4, limit = 9999)
        assertEquals(4L, resp.nextSeq)
        val req = server.takeRequest()
        assertEquals("/v1/sync/todos?since_seq=4&limit=200", req.path)
    }
}