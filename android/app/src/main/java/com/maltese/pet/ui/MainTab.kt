package com.maltese.pet.ui

/** 底部导航四个 Tab（纯 Kotlin 枚举，可 JVM 单测路由映射）。 */
enum class MainTab(val label: String) {
    Todo("待办"),
    Chat("聊天"),
    Plugins("插件"),
    Me("我的"),
    ;

    companion object {
        fun fromWidgetTab(value: String?): MainTab? = when (value?.lowercase()) {
            "todo" -> Todo
            "chat" -> Chat
            "plugins" -> Plugins
            "settings", "me" -> Me
            else -> null
        }
    }
}
