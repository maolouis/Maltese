package com.maltese.pet.widget

import com.maltese.pet.sync.SyncJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PetWidgetStateTest {
    @Test
    fun persistedCharacterRoundTripsAndUnknownValuesFallBack() {
        for (character in PetCharacter.entries) {
            assertEquals(character, PetWidgetState.character(character.name))
            val other = PetWidgetState.nextCharacter(character)
            assertTrue(other != character)
            assertEquals(character, PetWidgetState.nextCharacter(other))
        }
        assertEquals(PetCharacter.XIAOBAI, PetWidgetState.character(null))
        assertEquals(PetCharacter.XIAOBAI, PetWidgetState.character("invalid"))
    }

    @Test
    fun moodsCycleAndRecoverFromInvalidIndices() {
        var index = 0
        for (expected in listOf(PetMood.HAPPY, PetMood.CURIOUS, PetMood.SLEEPY)) {
            assertEquals(expected, PetWidgetState.mood(index))
            index = PetWidgetState.nextMood(index)
        }
        assertEquals(0, index)
        assertEquals(PetMood.SLEEPY, PetWidgetState.mood(-1))
        assertTrue(PetWidgetState.nextMood(Int.MAX_VALUE) in 0..2)
    }

    @Test
    fun readsLegacyCountBeyondPreviewLengthAndLastSync() {
        val raw = """
            {
                "activeCount": 32,
                "items": [{"id":"a","title":"散步","completed":false}],
                "lastSuccessAtMs": 12345678
            }
        """.trimIndent()
        val cache = requireNotNull(PetWidgetState.decodeCache(raw))
        assertEquals("待办 32 · 散步", PetWidgetState.summary(cache))
        assertEquals(12345678L, cache.lastSuccessAtMs)
        assertFalse(cache.needsLogin)
    }

    @Test
    fun distinguishesMissingCacheFromEmptyListAndExpiredSession() {
        for (raw in listOf(null, "", "{", """{"activeCount":-1}""", """{"activeCount":2}""")) {
            assertNull(PetWidgetState.decodeCache(raw))
        }
        assertEquals("打开待办", PetWidgetState.summary(null))
        val cache = WidgetCache(needsLogin = true)
        val restored = PetWidgetState.decodeCache(SyncJson.encodeToString(WidgetCache.serializer(), cache))
        assertEquals(cache, restored)
        assertEquals("暂无待办", PetWidgetState.summary(restored))
    }

    @Test
    fun connectivityIsIndependentOfLastSuccessfulSync() {
        assertEquals("在线 · 未同步", PetWidgetState.compactStatus(true, null))
        val offline = PetWidgetState.compactStatus(false, 12345678)
        assertTrue(offline.startsWith("离线 · "))
        assertTrue(offline.contains(":"))
    }

    @Test
    fun refreshAcceptsFirstTapAndReopensExactlyAtBoundary() {
        val first = RefreshGate()
        assertTrue(first.accept(0))
        assertFalse(first.accept(0))
        assertFalse(first.accept(1499))
        assertTrue(RefreshGate().accept(1499))
        assertTrue(first.accept(1500))
    }

    @Test
    fun requestCodesAreDisjointAcrossProvidersAndInstances() {
        val seen = mutableSetOf<Int>()
        for (id in 1..100) {
            for (offset in 0..WidgetSlotModel.PURPOSE_REFRESH) {
                assertTrue(seen.add(WidgetSlotModel.requestCodeFor(id, offset)))
            }
            for (action in PetAction.entries) {
                assertTrue(seen.add(PetWidgetState.requestCodeFor(id, action)))
            }
        }
    }

    @Test
    fun deletionOnlyRemovesTheTargetInstanceKeys() {
        val keys = mutableSetOf("character_1", "mood_1", "character_10", "mood_10")
        keys.removeAll(PetWidgetState.keysForDeletion(1))
        assertEquals(setOf("character_10", "mood_10"), keys)
    }

    @Test
    fun narrowAndUnknownSizesHideSecondaryActions() {
        assertFalse(PetWidgetState.expanded(0))
        assertFalse(PetWidgetState.expanded(110))
        assertFalse(PetWidgetState.expanded(209))
        assertTrue(PetWidgetState.expanded(210))
        assertTrue(PetWidgetState.expanded(320))
    }
}
