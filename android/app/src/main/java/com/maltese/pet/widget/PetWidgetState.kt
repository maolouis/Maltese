package com.maltese.pet.widget

import com.maltese.pet.sync.SyncJson
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

enum class PetCharacter(val label: String) {
    XIAOBAI("小白"),
    XIAOJIMAO("小鸡毛"),
}

enum class PetMood(val title: String, val line: String) {
    HAPPY("开心", "今天也要元气满满"),
    CURIOUS("好奇", "下一件事是什么呀？"),
    SLEEPY("困困", "一起歇一会儿吧"),
}

// TodoWidgetProvider uses offsets 0..8 within each 16-code block.
enum class PetAction(val offset: Int) {
    INTERACT(9),
    CHARACTER(10),
    REFRESH(11),
    TODO(12),
    CHAT(13),
    ADD(14),
}

class RefreshGate {
    private var lastMs: Long? = null

    @Synchronized
    fun accept(nowMs: Long): Boolean {
        val previous = lastMs
        if (previous != null && nowMs - previous in 0L until 1_500L) return false
        lastMs = nowMs
        return true
    }
}

object PetWidgetState {
    fun character(value: String?): PetCharacter =
        PetCharacter.entries.find { it.name == value } ?: PetCharacter.XIAOBAI

    fun nextCharacter(current: PetCharacter): PetCharacter = when (current) {
        PetCharacter.XIAOBAI -> PetCharacter.XIAOJIMAO
        PetCharacter.XIAOJIMAO -> PetCharacter.XIAOBAI
    }

    fun mood(index: Int): PetMood = PetMood.entries[Math.floorMod(index, PetMood.entries.size)]

    fun nextMood(index: Int): Int = (mood(index).ordinal + 1) % PetMood.entries.size

    fun characterKey(id: Int) = "character_$id"
    fun moodKey(id: Int) = "mood_$id"
    fun keysForDeletion(id: Int) = listOf(characterKey(id), moodKey(id))

    fun requestCodeFor(id: Int, action: PetAction) = WidgetSlotModel.requestCodeFor(id, action.offset)

    fun decodeCache(raw: String?): WidgetCache? {
        if (raw.isNullOrBlank()) return null
        return runCatching {
            SyncJson.decodeFromString(WidgetCache.serializer(), raw)
        }.getOrNull()?.takeIf {
            it.activeCount >= 0 && (it.activeCount == 0 || it.items.any { item -> !item.completed })
        }
    }

    fun summary(cache: WidgetCache?): String {
        if (cache == null) return "打开待办"
        if (cache.activeCount == 0) return "暂无待办"
        val first = cache.items.firstOrNull { !it.completed }?.title.orEmpty().take(120)
        return "待办 ${cache.activeCount} · $first"
    }

    fun compactStatus(online: Boolean, lastSyncAtMs: Long?): String {
        val network = if (online) "在线" else "离线"
        val time = lastSyncAtMs?.let {
            SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(it))
        }
        return "$network · ${time ?: "未同步"}"
    }

    fun expanded(widthDp: Int) = widthDp >= 210
}
