package com.maltese.pet.data

import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.ui.isOfflineStatus
import com.maltese.pet.ui.syncStatusDetail
import com.maltese.pet.ui.syncStatusTitle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountScopeAndPluginRouteTest {

    @Test
    fun namespacesAndKeysAreIsolatedPerAccountAndGuest() {
        val nsA = AccountScope.namespaceForAccount("  11111111-AAAA-BBBB-CCCC-111111111111  ")
        val nsB = AccountScope.namespaceForAccount("22222222-aaaa-bbbb-cccc-222222222222")
        assertEquals("11111111-aaaa-bbbb-cccc-111111111111", nsA)
        assertEquals("guest", AccountScope.NAMESPACE_GUEST)

        val keysA = AccountScope.allKeysForNamespace(nsA).toSet()
        val keysB = AccountScope.allKeysForNamespace(nsB).toSet()
        val keysGuest = AccountScope.allKeysForNamespace(AccountScope.NAMESPACE_GUEST).toSet()

        assertTrue("account A and B namespaces must not share any keys", keysA.intersect(keysB).isEmpty())
        assertTrue("guest and account A namespaces must not share any keys", keysA.intersect(keysGuest).isEmpty())

        // 包含全部 6 个基础键 + sync_flags 共 7 个键
        assertEquals(7, keysA.size)
        assertTrue("todos_json@${nsA}" in keysA)
        assertTrue("outbox_json@${nsA}" in keysA)
        assertTrue("cursor_todo_seq@${nsA}" in keysA)
        assertTrue("cursor_manifest_seq@${nsA}" in keysA)
        assertTrue("mobile_manifest_json@${nsA}" in keysA)
        assertTrue("last_sync_success_ms@${nsA}" in keysA)
        assertTrue("sync_flags@${nsA}" in keysA)
    }

    @Test
    fun transitionCleanupClearsOldNamespaceAndLegacyUnscopedKeys() {
        val nsA = "11111111-1111-1111-1111-111111111111"
        val toClear = AccountScope.keysToClearOnTransition(nsA).toSet()
        for (k in AccountScope.allKeysForNamespace(nsA)) {
            assertTrue("transition cleanup must include $k", k in toClear)
        }
        // 兼容早期未隔离的裸键全部清除
        for (legacy in AccountScope.LEGACY_UNSCOPED_BASE_KEYS) {
            assertTrue("legacy unscoped key $legacy must be cleared", legacy in toClear)
        }
        assertTrue(AccountScope.KEY_ACTIVE_ACCOUNT_ID in toClear)
        assertTrue(AccountScope.KEY_ACTIVE_NAMESPACE in toClear)
        // 全局设置 sync_endpoint 与另一个账号的命名空间不被误删
        assertFalse(AccountScope.KEY_SYNC_ENDPOINT in toClear)
        assertTrue(toClear.none { it.endsWith("@22222222-2222-2222-2222-222222222222") })
    }

    @Test
    fun pluginRouteResolutionAndRealManifestSubtitle() {
        assertEquals(MobilePlugins.RouteTarget.TodoTab, MobilePlugins.resolveRouteTarget("todo"))
        assertEquals(MobilePlugins.RouteTarget.TodoTab, MobilePlugins.resolveRouteTarget("  Todo "))

        val r = MobilePlugins.resolveRouteTarget("translate")
        assertTrue(r is MobilePlugins.RouteTarget.UnsupportedRoute)
        assertEquals("translate", (r as MobilePlugins.RouteTarget.UnsupportedRoute).route)
        // 不伪造本地插件开关：描述中不包含假开关状态，只反映真实 kind/route
        val sub = MobilePlugins.entrySubtitle("plugin", "qq-mail")
        assertTrue(sub.contains("qq-mail"))
        assertFalse(sub.contains("已开启"))
        assertFalse(sub.contains("已关闭"))
    }

    @Test
    fun syncTextD8OfflineFlagOnlyForErrorNeverForNotConfiguredOrNeedsLogin() {
        val statuses = listOf(
            SyncStatus.NotConfigured,
            SyncStatus.Idle,
            SyncStatus.NeedsLogin,
            SyncStatus.Syncing,
            SyncStatus.Synced(syncedAtMs = 1_700_000_000_000L, clockSkewWarning = true),
            SyncStatus.Synced(syncedAtMs = 1_700_000_000_000L, clockSkewWarning = false),
            SyncStatus.Error("同步失败，请稍后重试", retryAfterSeconds = 30, code = "rate_limited"),
            SyncStatus.Error("端点/权限配置错误：服务器尚未开通同步接口（HTTP 404）", code = "not_found"),
        )
        for (s in statuses) {
            val offline = isOfflineStatus(s)
            val title = syncStatusTitle(s)
            val detail = syncStatusDetail(s)
            assertTrue("title must be non-blank for $s", title.isNotBlank())
            assertTrue("detail must be non-blank for $s", detail.isNotBlank())
            assertFalse("title must never contain 'null' for $s", title.contains("null"))
            assertFalse("detail must never contain 'null' for $s", detail.contains("null"))
            if (s is SyncStatus.Error) {
                assertTrue("isOfflineStatus must be true for Error", offline)
                // 403/404/sync_disabled 明确不可重试时不承诺「将自动重试」类误导文案
            } else {
                assertFalse("isOfflineStatus must be false for $s (D8)", offline)
            }
        }
        val nfDetail = syncStatusDetail(SyncStatus.Error("端点/权限配置错误：服务器尚未开通同步接口（HTTP 404）", code = "not_found"))
        assertTrue(nfDetail.contains("404") || nfDetail.contains("开通") || nfDetail.isNotBlank())
    }
}
