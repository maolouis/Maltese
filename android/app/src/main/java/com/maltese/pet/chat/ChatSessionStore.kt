package com.maltese.pet.chat

import com.maltese.pet.sync.SyncApiException
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * 路线 A 纯内存聊天会话仓库（零落库架构保证）：
 * 本类刻意不引用任何 `android.content.Context` / `File` / `SharedPreferences` / `DataStore`，
 * 所有聊天正文仅存在于进程内 `MutableStateFlow`，进程退出、登出或账号切换即彻底清空。
 *
 * 契约兼容（自动协商，均保持纯内存与 1s 轮询）：
 * - 默认走 `FrozenSendPoll`（`POST /v1/chat-relay/send` + `GET /v1/chat-relay/poll?since_id=`）；
 * - 若 `/send` 或 `/poll` 返回 HTTP 404/405（说明服务端是 Track 1 实际 `/messages` 版本），自动切换 `SessionMessages`：
 *   发送走 `POST /v1/chat-relay/messages`（只带 `text` 与 UUID `request_id`），1s 轮询改走 `GET /v1/chat-relay/messages/{request_id}`
 *   （绝不调用 PC 专用的 `POST /v1/chat-relay/poll`），拿到 `replied` 回复后立即 `ack` 释放服务端内存中的回复正文。
 */
class ChatSessionStore(
    private val scope: CoroutineScope,
    private val baseUrlProvider: () -> String,
    private val tokenProvider: () -> String?,
    private val refreshTokenHandler: suspend (String) -> String?,
    private val apiFactory: (baseUrl: String, tokenProvider: () -> String?) -> ChatRelayApi = { base, tp ->
        HttpChatRelayApi(baseUrl = base, tokenProvider = tp)
    },
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    private class PendingSession(
        val requestId: String,
        val text: String,
        val expiresAtMs: Long,
    )

    private val _state = MutableStateFlow(ChatUiState())
    val state: StateFlow<ChatUiState> = _state.asStateFlow()

    private val pollMutex = Mutex()
    private var pollJob: Job? = null
    private var typewriterJob: Job? = null
    private var sinceId: String? = null
    private var transportMode: ChatTransportMode = ChatTransportMode.FrozenSendPoll
    private val pendingSessions = LinkedHashMap<String, PendingSession>()
    private var sessionPollCursor: Int = 0

    fun startPolling() {
        if (pollJob?.isActive == true) return
        _state.update { it.copy(pollActive = true) }
        pollJob = scope.launch {
            while (isActive) {
                runSinglePoll()
                delay(ChatLogic.POLL_INTERVAL_MS)
            }
        }
        ensureTypewriterRunning()
    }

    fun stopPolling() {
        pollJob?.cancel()
        pollJob = null
        _state.update { it.copy(pollActive = false) }
    }

    fun refreshNow() {
        scope.launch { runSinglePoll() }
    }

    fun send(rawText: String, onResult: ((Boolean, String?) -> Unit)? = null) {
        ChatLogic.validateOutgoingText(rawText)?.let { reason ->
            _state.update { it.copy(banner = reason) }
            onResult?.invoke(false, reason)
            return
        }
        val text = rawText.trim()
        if (_state.value.sending) return

        scope.launch {
            if (tokenProvider().isNullOrBlank()) {
                val msg = "请先在「我的」登录后再聊天"
                _state.update { it.copy(banner = msg, sending = false) }
                onResult?.invoke(false, msg)
                return@launch
            }
            // Frozen 模式由 1s 轮询持续刷新 pcOnline，离线时可即时短路；
            // SessionMessages 模式空闲时不向 PC /poll 发心跳，pcOnline 可能过期，用户主动发送仍尝试一次并由服务端实时判定。
            if (_state.value.pcOnline == false && transportMode == ChatTransportMode.FrozenSendPoll) {
                _state.update { it.copy(banner = ChatLogic.PC_OFFLINE_MESSAGE, sending = false) }
                onResult?.invoke(false, ChatLogic.PC_OFFLINE_MESSAGE)
                return@launch
            }

            _state.update { it.copy(sending = true, banner = null) }
            val clientMsgId = UUID.randomUUID().toString()
            try {
                if (transportMode == ChatTransportMode.FrozenSendPoll) {
                    try {
                        val resp = callSendFrozen(text, clientMsgId)
                        _state.update { cur -> ChatLogic.applySendSuccess(cur, clientMsgId, text, resp, nowMs()) }
                        if (!resp.pcOnline || !resp.ok) {
                            val msg = if (!resp.pcOnline) ChatLogic.PC_OFFLINE_MESSAGE else "消息未能送达电脑端，请稍后重试"
                            onResult?.invoke(false, msg)
                            return@launch
                        }
                        ensureTypewriterRunning()
                        runSinglePoll()
                        onResult?.invoke(true, null)
                        return@launch
                    } catch (e: SyncApiException) {
                        if (isUnsupportedRoute(e)) {
                            transportMode = ChatTransportMode.SessionMessages
                            sendSessionMessages(text, clientMsgId, onResult)
                            return@launch
                        }
                        throw e
                    }
                } else {
                    sendSessionMessages(text, clientMsgId, onResult)
                }
            } catch (e: SyncApiException) {
                _state.update { cur ->
                    when {
                        e.code == "unauthorized" || e.httpStatus == 401 -> cur.copy(sending = false, banner = "登录已失效，请到「我的」重新登录")
                        isUnsupportedRoute(e) -> cur.copy(sending = false, banner = "当前服务端未开通聊天中继接口（404/405）")
                        else -> ChatLogic.applySendFailure(cur, e.code, e.message ?: "发送失败，请检查网络")
                    }
                }
                onResult?.invoke(false, e.message)
            } catch (e: Exception) {
                val msg = "发送失败（${e.javaClass.simpleName}）"
                _state.update { it.copy(sending = false, banner = msg) }
                onResult?.invoke(false, msg)
            }
        }
    }

    private suspend fun sendSessionMessages(text: String, requestId: String, onResult: ((Boolean, String?) -> Unit)?) {
        try {
            val resp = callCreateSessionWithRefresh(text, requestId)
            val sid = resp.requestId.ifBlank { requestId }
            _state.update { cur -> ChatLogic.applySessionUpdate(cur, resp, sid, text, nowMs()) }

            when {
                resp.status == "replied" -> {
                    ackSessionSafely(sid)
                    ensureTypewriterRunning()
                    onResult?.invoke(true, null)
                }
                !resp.pcOnline || resp.status == "pc_offline" -> {
                    if (sid !in pendingSessions && pendingSessions.size < MAX_TRACKED_SESSIONS) {
                        val exp = if (resp.expiresAtMs > 0L) resp.expiresAtMs else nowMs() + SESSION_TTL_FALLBACK_MS
                        pendingSessions[sid] = PendingSession(sid, text, exp)
                    }
                    _state.update { it.copy(banner = ChatLogic.PC_OFFLINE_MESSAGE, sending = false) }
                    onResult?.invoke(false, ChatLogic.PC_OFFLINE_MESSAGE)
                }
                else -> {
                    val exp = if (resp.expiresAtMs > 0L) resp.expiresAtMs else nowMs() + SESSION_TTL_FALLBACK_MS
                    if (pendingSessions.size < MAX_TRACKED_SESSIONS || sid in pendingSessions) {
                        pendingSessions[sid] = PendingSession(sid, text, exp)
                    }
                    ensureTypewriterRunning()
                    onResult?.invoke(true, null)
                }
            }
        } catch (e: SyncApiException) {
            val msg = when {
                e.httpStatus == 413 || e.code == "payload_too_large" -> "消息过长，超过 8KB 上限"
                e.code == "queue_full" || e.code == "rate_limited" -> e.message ?: "发送太频繁，请稍后再试"
                e.code == "chat_relay_disabled" -> "聊天中继服务暂未开启"
                else -> e.message ?: "发送失败，请稍后重试"
            }
            _state.update { it.copy(sending = false, banner = msg) }
            onResult?.invoke(false, msg)
        }
    }

    fun clearInMemory() {
        stopPolling()
        typewriterJob?.cancel()
        typewriterJob = null
        sinceId = null
        pendingSessions.clear()
        sessionPollCursor = 0
        transportMode = ChatTransportMode.FrozenSendPoll
        _state.value = ChatUiState()
    }

    fun onAccountChanged() {
        clearInMemory()
    }

    private fun isUnsupportedRoute(e: SyncApiException): Boolean =
        e.httpStatus == 404 || e.httpStatus == 405 || e.code == "method_not_allowed" ||
            (e.code == "not_found" && (e.httpStatus == 404 || e.httpStatus == 405))

    private suspend fun callSendFrozen(text: String, clientMsgId: String): ChatSendResponse {
        val api = apiFactory(baseUrlProvider(), tokenProvider)
        try {
            return api.send(text, clientMsgId)
        } catch (e: SyncApiException) {
            if ((e.httpStatus == 401 || e.code == "unauthorized") && !isUnsupportedRoute(e)) {
                val failed = tokenProvider() ?: throw e
                val fresh = refreshTokenHandler(failed)
                if (!fresh.isNullOrBlank()) return apiFactory(baseUrlProvider(), tokenProvider).send(text, clientMsgId)
            }
            throw e
        }
    }

    private suspend fun callCreateSessionWithRefresh(text: String, requestId: String): ChatSessionStatusResponse {
        val api = apiFactory(baseUrlProvider(), tokenProvider)
        try {
            return api.createSessionMessage(text, requestId)
        } catch (e: SyncApiException) {
            if (e.httpStatus == 401 || e.code == "unauthorized") {
                val failed = tokenProvider() ?: throw e
                val fresh = refreshTokenHandler(failed)
                if (!fresh.isNullOrBlank()) return apiFactory(baseUrlProvider(), tokenProvider).createSessionMessage(text, requestId)
            }
            throw e
        }
    }

    private suspend fun ackSessionSafely(requestId: String) {
        if (requestId.isBlank()) return
        runCatching { apiFactory(baseUrlProvider(), tokenProvider).ackSessionMessage(requestId) }
    }

    private suspend fun runSinglePoll() {
        if (tokenProvider().isNullOrBlank()) {
            _state.update { it.copy(banner = "请先在「我的」登录后使用聊天中继") }
            return
        }
        pollMutex.withLock {
            if (transportMode == ChatTransportMode.FrozenSendPoll) {
                val switched = runFrozenPollTick()
                if (switched) {
                    transportMode = ChatTransportMode.SessionMessages
                    pollSessionsTick()
                }
            } else {
                pollSessionsTick()
            }
        }
    }

    /** @return true 表示 `/poll` 路由不存在（404/405），应切换到 SessionMessages 模式。 */
    private suspend fun runFrozenPollTick(): Boolean {
        val api = apiFactory(baseUrlProvider(), tokenProvider)
        try {
            val resp = try {
                api.poll(sinceId)
            } catch (e: SyncApiException) {
                val failed = tokenProvider()
                if ((e.httpStatus == 401 || e.code == "unauthorized") && !isUnsupportedRoute(e) && failed != null) {
                    val fresh = refreshTokenHandler(failed)
                    if (!fresh.isNullOrBlank()) api.poll(sinceId) else throw e
                } else throw e
            }
            sinceId = ChatLogic.nextSinceId(sinceId, resp.messages)
            _state.update { cur -> ChatLogic.applyPollSuccess(cur, resp) }
            if (resp.messages.any { it.role == "assistant" }) ensureTypewriterRunning()
            return false
        } catch (e: SyncApiException) {
            if (isUnsupportedRoute(e)) return true
            when {
                e.code == "unauthorized" || e.httpStatus == 401 -> _state.update { it.copy(banner = "登录已失效，请到「我的」重新登录") }
                e.code == "chat_relay_disabled" -> _state.update { it.copy(banner = "聊天中继服务暂未开启") }
                e.code == "network_error" -> {
                    if (_state.value.pcOnline == null) _state.update { it.copy(banner = "网络连接中…") }
                }
                else -> _state.update { it.copy(banner = e.message) }
            }
            return false
        }
    }

    /**
     * 模式 2 轮询：每次 tick 最多顺序查询 `MAX_SESSION_POLLS_PER_TICK` 个未完成会话（round-robin 公平轮转），
     * 既保证单条消息 1s 轮询，又防止多会话并发拉取触发服务端 180 次/分读限流。绝不调用 PC 端专用的 `POST /v1/chat-relay/poll`。
     */
    private suspend fun pollSessionsTick() {
        val now = nowMs()
        val expiredIds = pendingSessions.values.filter { now > it.expiresAtMs }.map { it.requestId }
        for (id in expiredIds) {
            pendingSessions.remove(id)
            ackSessionSafely(id)
        }
        if (expiredIds.isNotEmpty() && pendingSessions.isEmpty() && _state.value.banner != ChatLogic.PC_OFFLINE_MESSAGE) {
            if (_state.value.pcOnline != true) {
                _state.update { it.copy(banner = ChatLogic.PC_OFFLINE_MESSAGE, pcOnline = false) }
            }
        }

        if (pendingSessions.isEmpty()) return
        val snapshot = pendingSessions.values.toList()
        val count = snapshot.size
        val toPoll = ArrayList<PendingSession>()
        var picked = 0
        var idx = sessionPollCursor.mod(count)
        while (picked < minOf(count, MAX_SESSION_POLLS_PER_TICK)) {
            toPoll.add(snapshot[idx])
            idx = (idx + 1) % count
            picked++
        }
        sessionPollCursor = idx

        for (session in toPoll) {
            if (session.requestId !in pendingSessions) continue
            try {
                val resp = try {
                    apiFactory(baseUrlProvider(), tokenProvider).getSessionMessage(session.requestId)
                } catch (e: SyncApiException) {
                    val failed = tokenProvider()
                    if ((e.httpStatus == 401 || e.code == "unauthorized") && failed != null) {
                        val fresh = refreshTokenHandler(failed)
                        if (!fresh.isNullOrBlank()) {
                            apiFactory(baseUrlProvider(), tokenProvider).getSessionMessage(session.requestId)
                        } else throw e
                    } else throw e
                }
                _state.update { cur ->
                    ChatLogic.applySessionUpdate(cur, resp, session.requestId, session.text, nowMs())
                }
                if (resp.status == "replied" || resp.status == "timeout") {
                    pendingSessions.remove(session.requestId)
                    ackSessionSafely(resp.requestId.ifBlank { session.requestId })
                    if (resp.status == "replied") ensureTypewriterRunning()
                }
            } catch (e: SyncApiException) {
                when {
                    e.httpStatus == 404 || e.code == "not_found" -> {
                        pendingSessions.remove(session.requestId)
                    }
                    e.httpStatus == 401 || e.code == "unauthorized" -> {
                        _state.update { it.copy(banner = "登录已失效，请到「我的」重新登录") }
                    }
                    e.code == "network_error" -> {
                        // 网络抖动保留现有状态，下一拍自动重试
                    }
                    else -> {
                        _state.update { it.copy(banner = e.message) }
                    }
                }
            }
        }
    }

    private fun ensureTypewriterRunning() {
        if (typewriterJob?.isActive == true) return
        typewriterJob = scope.launch {
            while (isActive) {
                val current = _state.value.messages
                if (!ChatLogic.hasUnrevealed(current)) break
                val (next, more) = ChatLogic.advanceTypewriter(current)
                _state.update { it.copy(messages = next) }
                if (!more) break
                delay(ChatLogic.TYPEWRITER_TICK_MS)
            }
        }
    }

    private companion object {
        const val MAX_SESSION_POLLS_PER_TICK = 2
        const val MAX_TRACKED_SESSIONS = 20
        const val SESSION_TTL_FALLBACK_MS = 60_000L
    }
}