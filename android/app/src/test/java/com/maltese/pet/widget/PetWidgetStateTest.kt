package com.maltese.pet.widget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
class PetWidgetStateTest {
    @Test fun characterAndMoodCyclePersistableValues() { assertEquals(PetCharacter.XIAOBAI, PetWidgetState.character("XIAOBAI")); assertEquals(PetCharacter.XIAOJIMAO, PetWidgetState.nextCharacter(PetCharacter.XIAOBAI)); assertEquals(0, PetWidgetState.nextMood(2)) }
    @Test fun invalidCharacterFallsBack() { assertEquals(PetCharacter.XIAOBAI, PetWidgetState.character("bad")); assertTrue(PetWidgetState.compactStatus(false, null).contains("离线")) }
}
private val PetCharacter.XIAOBAI get() = PetCharacter.XIAOBAI
