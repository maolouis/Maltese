package com.maltese.pet.widget
import java.util.Locale
enum class PetCharacter(val label: String) { XIAOBAI("小白"), XIAOJIMAO("小鸡毛") }
data class PetMood(val title: String, val line: String)
object PetWidgetState {
    private val moods = listOf(PetMood("开心", "今天也要元气满满"), PetMood("专注", "我陪你完成一件小事"), PetMood("困困", "休息一下再继续吧"))
    fun character(value: String?): PetCharacter = runCatching { PetCharacter.valueOf(value ?: "") }.getOrDefault(PetCharacter.XIAOBAI)
    fun mood(index: Int): PetMood = moods[Math.floorMod(index, moods.size)]
    fun nextCharacter(current: PetCharacter) = if (current == PetCharacter.XIAOBAI) PetCharacter.XIAOJIMAO else PetCharacter.XIAOBAI
    fun nextMood(index: Int) = Math.floorMod(index + 1, moods.size)
    fun compactStatus(online: Boolean, lastSyncAtMs: Long?) = when { !online -> "离线 · 使用本地缓存"; lastSyncAtMs == null -> "在线 · 等待首次同步"; else -> "在线 · 已同步 ${java.text.SimpleDateFormat("HH:mm", Locale.getDefault()).format(java.util.Date(lastSyncAtMs))}" }
}
