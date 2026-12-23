package com.maltese.pet.chat

import com.maltese.pet.sync.PushOp
import com.maltese.pet.sync.SyncApiException
import com.maltese.pet.sync.SyncPlanner
import com.maltese.pet.sync.TodoItem
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.serialization.json.Json
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatLogicAndSessionTest {

    @Test
    fun codePointSlicingNeverSplitsSurrogatePairsOrEmoji() {
        val text = "A🐶B🎉\uD83D\uDC36Z" // A + 🐶 + B + 🎉 + 🐶 + Z = 6 code points，字符数 > 6
        assertEquals(6, ChatLogic.codePointCount(text))
        assertEquals("", ChatLogic.prefixByCodePoints(text, 0))
        assertEquals("A", ChatLogic.prefixByCodePoints(text, 1))
        assertEquals("A🐶", ChatLogic.prefixByCodePoints(text, 2))
        assertEquals("A🐶B🎉🐶", ChatLogic.prefixByCodePoints(text, 5))
        assertEquals(text, ChatLogic.prefixByCodePoints(text, 6))
        assertEquals(text, ChatLogic.prefixByCodePoints(text, 999)) // 超界安全截到全长
        assertEquals("", ChatLogic.prefixByCodePoints(text, -5))

        // 逐拍推进时每个中间结果都不能包含未配对的 surrogate
        var bubbles = listOf(ChatBubble("b1", isUser = false, fullText = text, revealedCodePoints = 0, createdAtMs = 1L))
        var steps = 0
        while (ChatLogic.hasUnrevealed(bubbles)) {
            val (next, _) = ChatLogic.advanceTypewriter(bubbles, maxCharsPerTick = 1)
            bubbles = next
            for (b in bubbles) {
                val s = b.displayText
                if (s.isNotEmpty()) {
                    assertFalse("dangling high surrogate at step $steps", Character.isHighSurrogate(s.last()))
                }
                if (s.length >= 2) {
                    assertFalse("dangling low surrogate at step $steps", Character.isLowSurrogate(s.first()))
                }
            }
            steps++
            assertTrue(steps <= 20)
        }
        assertEquals(text, bubbles[0].displayText)
    }

    @Test
    fun mergeByIdPreservesTypewriterProgressAndNeverDuplicates() {
        var state = ChatUiState()
        // 第 1 次轮询：收到电脑端回复 m1
        val msg1 = ChatRelayMessage(id = "m1", role = "assistant", text = "汪汪！主人你回来啦～", createdAtMs = 100L, done = true)
        state = ChatLogic.applyPollSuccess(state, ChatPollResponse(pcOnline = true, serverTimeMs = 100L, messages = listOf(msg1)))
        assertEquals(1, state.messages.size)
        assertEquals(0, state.messages[0].revealedCodePoints) // 新回复从头开始打字

        // 打字机揭示一部分
        val (advanced, _) = ChatLogic.advanceTypewriter(state.messages, maxCharsPerTick = 4)
        state = state.copy(messages = advanced)
        val progressBeforeNextPoll = state.messages[0].revealedCodePoints
        assertEquals(4, progressBeforeNextPoll)

        // 1 秒后又轮询到同一条消息 m1（且服务端 done 字段省略/false 又变成 true）：进度绝不能回退或重复
        state = ChatLogic.applyPollSuccess(
            state,
            ChatPollResponse(pcOnline = true, serverTimeMs = 1100L, messages = listOf(msg1.copy(done = false))),
        )
        assertEquals(1, state.messages.size)
        assertEquals(progressBeforeNextPoll, state.messages[0].revealedCodePoints)

        // 本地已发出的 user 消息通过 send 返回 id=m-user-1 加入，之后 poll 返回同 id 或新 id 同文本都不重复
        state = ChatLogic.applySendSuccess(
            state, localClientMsgId = "c-1", text = "小狗在吗",
            resp = ChatSendResponse(ok = true, id = "m-user-1", pcOnline = true), nowMs = 1200L,
        )
        assertEquals(2, state.messages.size)
        // 同 id 回传
        state = ChatLogic.applyPollSuccess(
            state,
            ChatPollResponse(pcOnline = true, serverTimeMs = 1300L, messages = listOf(ChatRelayMessage("m-user-1", "user", "小狗在吗", 1200L))),
        )
        assertEquals(2, state.messages.size)
        // 服务端生成了不同 id 但同文本/近似时间的回执回传
        state = ChatLogic.applyPollSuccess(
            state,
            ChatPollResponse(pcOnline = true, serverTimeMs = 1400L, messages = listOf(ChatRelayMessage("srv-other-id", "user", "小狗在吗", 1205L))),
        )
        assertEquals(2, state.messages.size)

        assertEquals("m-user-1", ChatLogic.nextSinceId("old-id", listOf(ChatRelayMessage("m-user-1", "user", "x", 200L), ChatRelayMessage("m1", "assistant", "y", 100L))))
        assertEquals("keep-me", ChatLogic.nextSinceId("keep-me", emptyList()))
    }

    @Test
    fun pcOfflineMappingAlwaysShowsExactChineseMessageAndNeverQueuesOffline() {
        // 纯 reducer：poll pc_online=false
        val s0 = ChatUiState()
        val sOffline = ChatLogic.applyPollSuccess(s0, ChatPollResponse(pcOnline = false, serverTimeMs = 1L))
        assertEquals(ChatLogic.PC_OFFLINE_MESSAGE, sOffline.banner)
        assertEquals("电脑不在线，无法回复", sOffline.banner)
        assertFalse(sOffline.pcOnline!!)

        // send 响应 pc_online=false：不插入任何本地气泡、显示原文提示
        val sSendOffline = ChatLogic.applySendSuccess(
            sOffline, "cid-1", "在吗", ChatSendResponse(ok = false, id = "", pcOnline = false), nowMs = 10L,
        )
        assertTrue(sSendOffline.messages.isEmpty())
        assertEquals("电脑不在线，无法回复", sSendOffline.banner)
        assertFalse(sSendOffline.sending)

        // 409/503 pc_offline 错误异常映射（经 HttpErrorSupport）
        for (httpCode in listOf(409, 503)) {
            val ex = com.maltese.pet.sync.HttpErrorSupport.parseHttpError(
                httpCode,
                okhttp3.Headers.Builder().build(),
                """{"error":{"code":"pc_offline","message":"pc offline"}}""",
                com.maltese.pet.sync.HttpErrorSupport.Scene.CHAT,
            )
            assertEquals("pc_offline", ex.code)
            assertEquals("电脑不在线，无法回复", ex.message)
        }
        val sFail = ChatLogic.applySendFailure(s0, "pc_offline", "电脑不在线，无法回复")
        assertEquals("电脑不在线，无法回复", sFail.banner)
        assertEquals(false, sFail.pcOnline)

        // 恢复在线后 PC 离线横幅自动消失
        val sBackOnline = ChatLogic.applyPollSuccess(sSendOffline, ChatPollResponse(pcOnline = true, messages = emptyList()))
        assertNull(sBackOnline.banner)
        assertEquals(true, sBackOnline.pcOnline)
    }

    @Test
    fun chatSessionStorePollsOnlyWhileStartedAndRevealsAssistantReplyByTypewriter() = runTest {
        val online = mutableListOf(true)
        var pollCalls = 0
        var sendCalls = 0
        var serverMessages = mutableListOf<ChatRelayMessage>()
        var token = "tok-initial"

        val fakeApi = object : ChatRelayApi {
            override suspend fun send(text: String, clientMsgId: String): ChatSendResponse {
                sendCalls++
                serverMessages.add(ChatRelayMessage("user-${serverMessages.size + 1}", "user", text, 2000L + sendCalls))
                // Kimi 适配器非流式：立即一次性给出完整回复（done=true）
                serverMessages.add(ChatRelayMessage("asst-1", "assistant", "汪汪！我是小金毛，今天也很想你呀～", 3000L, done = true))
                return ChatSendResponse(ok = true, id = "u-sent-$sendCalls", pcOnline = online.first())
            }

            override suspend fun poll(sinceId: String?): ChatPollResponse {
                pollCalls++
                return ChatPollResponse(pcOnline = online.first(), serverTimeMs = 4000L, messages = serverMessages.toList())
            }
        }

        val store = ChatSessionStore(
            scope = this,
            baseUrlProvider = { "http://127.0.0.1:8787" },
            tokenProvider = { token },
            refreshTokenHandler = { token },
            apiFactory = { _, _ -> fakeApi },
            nowMs = { 2_000L },
        )

        store.startPolling()
        runCurrent()
        assertEquals(1, pollCalls)
        assertTrue(store.state.value.pollActive)

        // 发送一句话：立即发出并补拉一次，服务端回复进入打字机揭示流程
        var sendResult: Boolean? = null
        store.send("小狗你好呀") { ok, _ -> sendResult = ok }
        runCurrent()
        assertTrue(sendResult == true)
        assertEquals(1, sendCalls)
        val initialText = store.state.value.messages.last().displayText
        assertTrue("new assistant reply should start partially revealed (typewriter)", store.state.value.messages.last().isRevealing)
        assertTrue(initialText.length < store.state.value.messages.last().fullText.length)

        // 推进虚拟时间 5 秒：打字机应在 ~1s 内播完，同时期间发生了约 4~5 次 1s 轮询但进度没有被打断重置
        advanceTimeBy(5_000L)
        runCurrent()
        val lastBubble = store.state.value.messages.last()
        assertEquals("汪汪！我是小金毛，今天也很想你呀～", lastBubble.displayText)
        assertFalse(lastBubble.isRevealing)
        assertTrue("expected multiple 1s polls while active, got $pollCalls", pollCalls >= 4)

        // stopPolling 后（模拟切走 Tab / App 退后台）：10 秒内不再发起任何轮询
        store.stopPolling()
        runCurrent()
        val pollsAfterStop = pollCalls
        advanceTimeBy(10_000L)
        runCurrent()
        assertEquals(pollsAfterStop, pollCalls)
        assertFalse(store.state.value.pollActive)

        // PC 离线：重新 startPolling 检测到 pc_online=false → 顶部提示「电脑不在线，无法回复」且 send 不发网络
        online[0] = false
        store.startPolling()
        runCurrent()
        assertEquals("电脑不在线，无法回复", store.state.value.banner)
        assertEquals(false, store.state.value.pcOnline)
        val sendCallsBeforeOfflineAttempt = sendCalls
        var offlineCallbackMsg: String? = null
        var offlineCallbackCalled = false
        store.send("在吗") { _, msg -> offlineCallbackCalled = true; offlineCallbackMsg = msg }
        runCurrent()
        assertTrue(offlineCallbackCalled)
        assertEquals("电脑不在线，无法回复", offlineCallbackMsg)
        assertEquals(sendCallsBeforeOfflineAttempt, sendCalls)

        // clearInMemory：登出/账号切换清空内存正文与游标
        store.clearInMemory()
        assertTrue(store.state.value.messages.isEmpty())
        assertNull(store.state.value.pcOnline)
        store.stopPolling()
    }

    @Test
    fun sessionMessagesPureReducerMapsOfflineAndDeduplicatesReplies() {
        val reqId = "11111111-1111-4111-8111-111111111111"
        val pending = ChatSessionStatusResponse(ok = true, requestId = reqId, status = "pending", pcOnline = true, expiresAtMs = 60_000L)
        val s1 = ChatLogic.applySessionUpdate(ChatUiState(), pending, reqId, "汪？", 1000L)
        assertTrue(s1.pcOnline == true)
        assertEquals(1, s1.messages.size)
        assertTrue(s1.messages[0].isUser)
        assertEquals("汪？", s1.messages[0].fullText)

        val replied = pending.copy(status = "replied", replyText = "我在🐶")
        val s2 = ChatLogic.applySessionUpdate(s1, replied, reqId, null, 2000L)
        assertEquals(2, s2.messages.size)
        val s3 = ChatLogic.applySessionUpdate(s2, replied, reqId, null, 3000L)
        assertEquals("重复拉到同一回复不能重复插入气泡", 2, s3.messages.size)
        assertEquals(0, s3.messages.last().revealedCodePoints)

        val offlineResp = pending.copy(status = "pc_offline", pcOnline = false)
        val s4 = ChatLogic.applySessionUpdate(ChatUiState(), offlineResp, "other", "嗨", 4000L)
        assertEquals(false, s4.pcOnline)
        assertEquals("电脑不在线，无法回复", s4.banner)
        assertEquals("PC 离线时不伪造用户气泡入队展示", 0, s4.messages.size)
    }

    @Test
    fun chatSessionStoreFallsBackToSessionMessagesAndAutoAcksReplies() = runTest {
        var frozenSendCalls = 0
        var frozenPollCalls = 0
        var createCalls = 0
        var getCalls = 0
        val ackedIds = mutableListOf<String>()
        val sessionCreatedRequests = mutableListOf<String>()

        val fake = object : ChatRelayApi {
            override suspend fun send(text: String, clientMsgId: String): ChatSendResponse {
                frozenSendCalls++
                throw SyncApiException("not_found", "未知聊天中继路由", httpStatus = 404)
            }
            override suspend fun poll(sinceId: String?): ChatPollResponse {
                frozenPollCalls++
                throw SyncApiException("method_not_allowed", "Allow: POST", httpStatus = 405)
            }
            override suspend fun createSessionMessage(text: String, requestId: String): ChatSessionStatusResponse {
                createCalls++
                sessionCreatedRequests.add(text)
                return ChatSessionStatusResponse(ok = true, requestId = requestId, status = "pending", pcOnline = true, expiresAtMs = 1_000_000L)
            }
            override suspend fun getSessionMessage(requestId: String): ChatSessionStatusResponse {
                getCalls++
                return if (getCalls < 2) {
                    ChatSessionStatusResponse(ok = true, requestId = requestId, status = "processing", pcOnline = true, expiresAtMs = 1_000_000L)
                } else {
                    ChatSessionStatusResponse(ok = true, requestId = requestId, status = "replied", pcOnline = true, replyText = "汪！我在🐶", expiresAtMs = 1_000_000L)
                }
            }
            override suspend fun ackSessionMessage(requestId: String): Boolean {
                ackedIds.add(requestId)
                return true
            }
        }

        val store = ChatSessionStore(
            scope = this,
            baseUrlProvider = { "http://127.0.0.1:8787" },
            tokenProvider = { "tok-1" },
            refreshTokenHandler = { null },
            apiFactory = { _, _ -> fake },
            nowMs = { 100_000L },
        )

        store.send("小狗你在吗")
        runCurrent()
        assertEquals(1, frozenSendCalls)
        assertEquals(1, createCalls)
        assertEquals(listOf("小狗你在吗"), sessionCreatedRequests)
        assertTrue("切换后应显示用户气泡", store.state.value.messages.any { it.isUser && it.fullText == "小狗你在吗" })

        // 开启轮询：第一次 get → processing；1s 后第二次 get → replied + 自动 ack
        store.startPolling()
        advanceTimeBy(1_200)
        runCurrent()
        assertEquals("切换后绝不调用 Frozen /poll 或 PC /poll", 0, frozenPollCalls)
        assertTrue("收到 replied 后必须自动 ack 释放服务端内存", ackedIds.isNotEmpty())
        assertEquals("切换后不应出现 404 未开通提示", null, store.state.value.banner)

        // 打字机揭示完整回复
        advanceTimeBy(600)
        runCurrent()
        val asst = store.state.value.messages.lastOrNull { !it.isUser }
        assertNotNull(asst)
        assertEquals("汪！我在🐶", asst!!.displayText)

        // ack 后不再持续查询已完成的会话
        val getAfterAck = getCalls
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(getAfterAck, getCalls)

        store.stopPolling()
    }

    @Test
    fun httpChatRelayApiSessionEndpointsUseStrictBodyAndPaths() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val api = HttpChatRelayApi(
                baseUrl = server.url("/").toString(),
                tokenProvider = { "tok-chat" },
                allowCleartextLoopback = true,
            )
            val rid = "22222222-2222-4222-8222-222222222222"

            server.enqueue(
                MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"request_id":"$rid","status":"pending","pc_online":true,"reply_text":null,"expires_at_ms":999999}"""),
            )
            val created = api.createSessionMessage("你好小狗", rid)
            assertEquals(rid, created.requestId)
            assertEquals("pending", created.status)
            val postReq = server.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("POST", postReq.method)
            assertEquals("/v1/chat-relay/messages", postReq.path)
            assertEquals("Bearer tok-chat", postReq.getHeader("Authorization"))
            val bodyObj = Json.parseToJsonElement(postReq.body.readUtf8()).let { it as kotlinx.serialization.json.JsonObject }
            assertTrue("严格只允许 text 与 request_id 两个键", bodyObj.keys.size == 2 && bodyObj.containsKey("text") && bodyObj.containsKey("request_id"))

            server.enqueue(
                MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"request_id":"$rid","status":"replied","pc_online":true,"reply_text":"汪！"}"""),
            )
            val got = api.getSessionMessage(rid)
            assertEquals("replied", got.status)
            assertEquals("汪！", got.replyText)
            val getReq = server.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("GET", getReq.method)
            assertEquals("/v1/chat-relay/messages/$rid", getReq.path)

            server.enqueue(
                MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"deleted":true,"request_id":"$rid"}"""),
            )
            assertTrue(api.ackSessionMessage(rid))
            val ackReq = server.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("POST", ackReq.method)
            assertEquals("/v1/chat-relay/messages/$rid/ack", ackReq.path)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun tombstoneWithEmptyTitlePassesLocalPrecheckWhileNonDeletedRequiresTitle() {
        val tombstone = PushOp("op-1", TodoItem(id = "android-1", title = "", deleted = true, updatedAtMs = 1_700_000_000_000L))
        assertTrue("墓碑允许空标题（服务端强制擦除 title 并忽略 title 校验）", SyncPlanner.isLocallyValidOp(tombstone))
        val normalEmpty = tombstone.copy(item = tombstone.item.copy(deleted = false))
        assertFalse("非墓碑空标题仍须本地拦截", SyncPlanner.isLocallyValidOp(normalEmpty))
    }
}