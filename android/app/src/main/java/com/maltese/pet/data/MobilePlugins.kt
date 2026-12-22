package com.maltese.pet.data

/** 移动端插件/能力描述（MVP 占位；真实清单由桌面端经 /v1/sync/mobile-manifest 同步）。 */
data class MobilePluginDescriptor(
    val id: String,
    val name: String,
    val description: String,
)

object MobilePlugins {

    const val BUILTIN_TODO_ID = "todo"

    /**
     * 2.1.1 MVP 仅做清单级占位：这些条目开关默认关闭、仅本机保存，
     * 不会加载任何插件 HTML / 命令 / 凭据（详见 docs/android-todo-sync-protocol.md）。
     */
    val PLACEHOLDER_PLUGINS: List<MobilePluginDescriptor> = listOf(
        MobilePluginDescriptor(
            id = "video-automation",
            name = "视频自动化",
            description = "仅 Windows 桌面端支持；Android 端暂未实现（占位开关，默认关闭）",
        ),
        MobilePluginDescriptor(
            id = "relation",
            name = "关系",
            description = "仅 Windows 桌面端支持；Android 端暂未实现（占位开关，默认关闭）",
        ),
        MobilePluginDescriptor(
            id = "orca-monitor",
            name = "Orca 监工",
            description = "仅 Windows 桌面端支持；Android 端暂未实现（占位开关，默认关闭）",
        ),
    )
}