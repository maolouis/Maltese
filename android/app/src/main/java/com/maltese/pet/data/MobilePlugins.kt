package com.maltese.pet.data

/**
 * 移动端插件路由解析（QA D11：插件页只渲染真实 `/v1/sync/mobile-manifest` 的 `manifestEntries`，
 * 删除旧的 3 个本地假占位开关；点击 `route == "todo"` 跳转真实待办 Tab，其它 route 明确提示不在手机端打开）。
 */
object MobilePlugins {
    const val BUILTIN_TODO_ID = "todo"
    const val ROUTE_TODO = "todo"

    sealed interface RouteTarget {
        data object TodoTab : RouteTarget
        data class UnsupportedRoute(val route: String) : RouteTarget
    }

    fun resolveRouteTarget(route: String): RouteTarget =
        if (route.trim().equals(ROUTE_TODO, ignoreCase = true)) {
            RouteTarget.TodoTab
        } else {
            RouteTarget.UnsupportedRoute(route)
        }

    /** 插件/清单行副文案：展示真实 kind 与路由（不伪造任何本地插件开关状态）。 */
    fun entrySubtitle(kind: String, route: String): String {
        val kindLabel = when (kind) {
            "builtin" -> "内置能力"
            "plugin" -> "桌面插件"
            else -> kind.ifBlank { "清单项" }
        }
        val routeLabel = when (resolveRouteTarget(route)) {
            is RouteTarget.TodoTab -> "手机端可用 · 点击打开待办"
            is RouteTarget.UnsupportedRoute -> "route: $route（该路由仅桌面端提供页面）"
        }
        return "$kindLabel · $routeLabel"
    }
}
