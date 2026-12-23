package com.maltese.pet.chat

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * 路线 A 聊天中继协议 DTO。
 *
 * Android 端同时兼容两种 `/v1/chat-relay/` 契约（自动协商、无缝回退，均保证纯内存零落库与 1s 轮询 + 本地打字机）：
 * 1. `FrozenSendPoll`（协调者冻结契约）：
 *    - `POST /v1/chat-relay/send`：`{ text, client_msg_id }` → 200 `{ ok, id, pc_online }`（PC 离线 409/503 `pc_offline`）；
 *    - `GET /v1/chat-relay/poll?since_id=<id>`：200 `{ pc_online, server_time_ms, messages: [{ id, role, text, created_at_ms, done }] }`。
 * 2. `SessionMessages`（Track 1 `relation-worker/src/chat-relay.ts` 实际实现）：
 *    - 手机发消息：`POST /v1/chat-relay/messages`（仅允许字段 `{ text, request_id }`，`request_id` 为 UUID）；
 *    - 手机按请求拉取回复：`GET /v1/chat-relay/messages/{request_id}`（**绝不调用 PC 端专用的 `POST /poll`**，避免抢占 PC 队列/伪装 PC 心跳）；
 *    - 收到 `status == "replied"` 后立即调用 `POST /v1/chat-relay/messages/{request_id}/ack` 让服务端立刻从内存删除正文与回复。
 *
 * 红线：纯内存转发，不在手机本地持久化聊天正文，客户端绝不接触 APP_SECRET、绝不调用 `/internal/` 内部接口。
 */
enum class ChatTransportMode {
    FrozenSendPoll,
    SessionMessages,
}

// ---------- 模式 1：FrozenSendPoll ----------

@Serializable
data class ChatSendRequest(
    val text: String,
    @SerialName("client_msg_id") val clientMsgId: String,
)

@Serializable
data class ChatSendResponse(
    val ok: Boolean = false,
    val id: String = "",
    @SerialName("pc_online") val pcOnline: Boolean = false,
)

@Serializable
data class ChatRelayMessage(
    val id: String,
    val role: String = "assistant",
    val text: String = "",
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
    val done: Boolean = true,
)

@Serializable
data class ChatPollResponse(
    @SerialName("pc_online") val pcOnline: Boolean = false,
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    val messages: List<ChatRelayMessage> = emptyList(),
)

// ---------- 模式 2：SessionMessages（Track 1 chat-relay.ts） ----------

/** 严格只包含服务端白名单字段 text 与 request_id（多带 client_msg_id 会被服务端以 400 unknown_field 拒绝）。 */
@Serializable
data class ChatSessionCreateRequest(
    val text: String,
    @SerialName("request_id") val requestId: String,
)

@Serializable
data class ChatSessionStatusResponse(
    val ok: Boolean = false,
    @SerialName("request_id") val requestId: String = "",
    val status: String = "",
    @SerialName("pc_online") val pcOnline: Boolean = false,
    @SerialName("reply_text") val replyText: String? = null,
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
    @SerialName("replied_at_ms") val repliedAtMs: Long? = null,
    @SerialName("expires_at_ms") val expiresAtMs: Long = 0L,
    @SerialName("reply_expires_at_ms") val replyExpiresAtMs: Long? = null,
)

/** UI 聊天气泡（仅存在于内存 StateFlow，不加序列化注解，结构上防止被写盘）。 */
data class ChatBubble(
    val id: String,
    val isUser: Boolean,
    val fullText: String,
    val revealedCodePoints: Int,
    val createdAtMs: Long,
    val isError: Boolean = false,
) {
    val displayText: String
        get() = ChatLogic.prefixByCodePoints(fullText, revealedCodePoints)
    val isRevealing: Boolean
        get() = revealedCodePoints < ChatLogic.codePointCount(fullText)
}

data class ChatUiState(
    val messages: List<ChatBubble> = emptyList(),
    val pcOnline: Boolean? = null,
    val sending: Boolean = false,
    /** 顶部提示条（PC 离线时固定为「电脑不在线，无法回复」）。 */
    val banner: String? = null,
    val pollActive: Boolean = false,
)

/** 纯 Kotlin 打字机与消息合并逻辑（无 Android 依赖，可 JVM 单测）。 */
object ChatLogic {
    const val PC_OFFLINE_MESSAGE = "电脑不在线，无法回复"
    const val MAX_TEXT_UTF8_BYTES = 8 * 1024 // 服务端单条 text ≤8192 字节上限
    const val POLL_INTERVAL_MS = 1_000L
    const val TYPEWRITER_TICK_MS = 28L
    const val TYPEWRITER_CHARS_PER_TICK = 2

    fun codePointCount(text: String): Int = text.codePointCount(0, text.length)

    /** 按 Unicode code point 截取前 count 个字符（绝不把 emoji 代理对拆成半个乱码）。 */
    fun prefixByCodePoints(text: String, count: Int): String {
        val total = text.codePointCount(0, text.length)
        val safe = count.coerceIn(0, total)
        if (safe == total) return text
        val endIndex = text.offsetByCodePoints(0, safe)
        return text.substring(0, endIndex)
    }

    fun validateOutgoingText(raw: String): String? {
        val t = raw.trim()
        if (t.isEmpty()) return "请输入消息内容"
        if (t.any { it.isISOControl() && it != '\n' }) return "消息包含非法控制字符"
        if (t.toByteArray(Charsets.UTF_8).size > MAX_TEXT_UTF8_BYTES) return "单条消息过长（请控制在 8KB 以内）"
        return null
    }

    /** 合并服务端拉到的消息：按 id 去重；已存在消息保留当前打字进度，绝不每次 1s 轮询都重播打字机。 */
    fun mergeIncoming(existing: List<ChatBubble>, incoming: List<ChatRelayMessage>): List<ChatBubble> {
        if (incoming.isEmpty()) return existing
        val result = existing.toMutableList()
        val indexById = LinkedHashMap<String, Int>()
        for ((idx, b) in result.withIndex()) indexById[b.id] = idx

        for (m in incoming.sortedBy { it.createdAtMs }) {
            if (m.id.isBlank()) continue
            val existingIndex = indexById[m.id]
            if (existingIndex != null) {
                val cur = result[existingIndex]
                val newCp = codePointCount(m.text)
                result[existingIndex] = cur.copy(
                    fullText = m.text,
                    revealedCodePoints = cur.revealedCodePoints.coerceAtMost(newCp),
                    isUser = cur.isUser,
                )
            } else {
                val isUserRole = m.role == "user"
                if (isUserRole) {
                    val duplicateLocal = result.firstOrNull { b ->
                        b.isUser && b.fullText == m.text && kotlin.math.abs(b.createdAtMs - m.createdAtMs) < 120_000L
                    }
                    if (duplicateLocal != null) continue
                }
                val bubble = ChatBubble(
                    id = m.id,
                    isUser = isUserRole,
                    fullText = m.text,
                    revealedCodePoints = if (isUserRole) codePointCount(m.text) else 0,
                    createdAtMs = if (m.createdAtMs > 0L) m.createdAtMs else System.currentTimeMillis(),
                )
                indexById[bubble.id] = result.size
                result.add(bubble)
            }
        }
        return result
    }

    /** 打字机前进一步：所有未揭示完的消息各揭示最多 maxChars 个 code point；返回新列表与是否还有未揭示完的消息。 */
    fun advanceTypewriter(bubbles: List<ChatBubble>, maxCharsPerTick: Int = TYPEWRITER_CHARS_PER_TICK): Pair<List<ChatBubble>, Boolean> {
        var anyRemaining = false
        val next = bubbles.map { b ->
            val total = codePointCount(b.fullText)
            if (b.revealedCodePoints < total) {
                val nextCount = (b.revealedCodePoints + maxCharsPerTick.coerceAtLeast(1)).coerceAtMost(total)
                if (nextCount < total) anyRemaining = true
                b.copy(revealedCodePoints = nextCount)
            } else {
                b
            }
        }
        return next to anyRemaining
    }

    fun hasUnrevealed(bubbles: List<ChatBubble>): Boolean = bubbles.any { it.isRevealing }

    fun nextSinceId(currentSinceId: String?, incoming: List<ChatRelayMessage>): String? {
        if (incoming.isEmpty()) return currentSinceId
        val last = incoming.maxByOrNull { it.createdAtMs } ?: incoming.last()
        return last.id.takeIf { it.isNotBlank() } ?: currentSinceId
    }

    fun applyPollSuccess(current: ChatUiState, resp: ChatPollResponse): ChatUiState {
        val merged = mergeIncoming(current.messages, resp.messages)
        return current.copy(
            messages = merged,
            pcOnline = resp.pcOnline,
            banner = when {
                !resp.pcOnline -> PC_OFFLINE_MESSAGE
                current.banner == PC_OFFLINE_MESSAGE -> null
                else -> current.banner
            },
        )
    }

    fun applySendSuccess(current: ChatUiState, localClientMsgId: String, text: String, resp: ChatSendResponse, nowMs: Long): ChatUiState {
        if (!resp.pcOnline) {
            return current.copy(sending = false, pcOnline = false, banner = PC_OFFLINE_MESSAGE)
        }
        if (!resp.ok) {
            return current.copy(sending = false, banner = "消息未能送达电脑端，请稍后重试")
        }
        val bubbleId = resp.id.ifBlank { localClientMsgId }
        if (current.messages.any { it.id == bubbleId }) {
            return current.copy(sending = false, pcOnline = true, banner = null)
        }
        val bubble = ChatBubble(
            id = bubbleId,
            isUser = true,
            fullText = text,
            revealedCodePoints = codePointCount(text),
            createdAtMs = nowMs,
        )
        return current.copy(
            messages = current.messages + bubble,
            sending = false,
            pcOnline = true,
            banner = null,
        )
    }

    fun applySendFailure(current: ChatUiState, errorCode: String?, message: String): ChatUiState {
        val offline = errorCode == "pc_offline"
        return current.copy(
            sending = false,
            pcOnline = if (offline) false else current.pcOnline,
            banner = if (offline) PC_OFFLINE_MESSAGE else message,
        )
    }

    /** SessionMessages 模式状态合并：已 ack 的回复通过固定气泡 id 天然去重，打字进度不回退。 */
    fun applySessionUpdate(
        current: ChatUiState,
        resp: ChatSessionStatusResponse,
        localRequestId: String,
        localText: String?,
        nowMs: Long,
    ): ChatUiState {
        val sid = resp.requestId.ifBlank { localRequestId }
        val userBubbleId = "u-$sid"
        val assistantBubbleId = "asst-$sid"
        val nextMessages = current.messages.toMutableList()
        val offline = !resp.pcOnline || resp.status == "pc_offline"

        if (!localText.isNullOrBlank() && !offline && nextMessages.none { it.id == userBubbleId }) {
            nextMessages.add(
                ChatBubble(
                    id = userBubbleId,
                    isUser = true,
                    fullText = localText,
                    revealedCodePoints = codePointCount(localText),
                    createdAtMs = if (resp.createdAtMs > 0L) resp.createdAtMs else nowMs,
                ),
            )
        }

        if (resp.status == "replied" && !resp.replyText.isNullOrBlank() && nextMessages.none { it.id == assistantBubbleId }) {
            nextMessages.add(
                ChatBubble(
                    id = assistantBubbleId,
                    isUser = false,
                    fullText = resp.replyText,
                    revealedCodePoints = 0,
                    createdAtMs = resp.repliedAtMs ?: nowMs,
                ),
            )
        }

        val nextBanner = when {
            offline -> PC_OFFLINE_MESSAGE
            resp.status == "timeout" -> "电脑端回复超时，请稍后重试"
            resp.status == "replied" || current.banner == PC_OFFLINE_MESSAGE -> null
            else -> current.banner
        }

        return current.copy(
            messages = nextMessages,
            pcOnline = !offline && resp.pcOnline,
            banner = nextBanner,
            sending = false,
        )
    }
}