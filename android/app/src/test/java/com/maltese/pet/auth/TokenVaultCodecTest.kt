package com.maltese.pet.auth

import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TokenVaultCodecTest {

    private fun newAes256Key(): SecretKey {
        val kg = KeyGenerator.getInstance("AES")
        kg.init(256)
        return kg.generateKey()
    }

    @Test
    fun realAesGcmRoundTripPreservesSession() {
        val box = JcaAesGcmSecretBox(newAes256Key())
        val session = StoredSession(
            accountId = "11111111-2222-3333-4444-555555555555",
            deviceId = "dev-001",
            deviceToken = "dt-secret-device-token-abcdef123456",
            refreshToken = "rt-secret-refresh-token-xyz987654",
            savedAtMs = 1_700_000_123_456L,
        )
        val encoded = TokenVaultCodec.encode(session, box)
        assertTrue(encoded.startsWith(TokenVaultCodec.VERSION_PREFIX))
        // 密文中绝不能出现任何明文凭据片段
        assertFalse(encoded.contains(session.deviceToken))
        assertFalse(encoded.contains(session.refreshToken))
        assertFalse(encoded.contains(session.accountId))
        assertFalse(encoded.contains("device_token"))

        val decoded = TokenVaultCodec.decode(encoded, box)
        assertEquals(session, decoded)
    }

    @Test
    fun randomIvProducesDifferentCiphertextForSameSession() {
        val box = JcaAesGcmSecretBox(newAes256Key())
        val session = StoredSession("acc", "dev", "token-a", "refresh-a", savedAtMs = 42L)
        val c1 = TokenVaultCodec.encode(session, box)
        val c2 = TokenVaultCodec.encode(session, box)
        assertNotEquals(c1, c2)
        // 各自均可解密回同一会话
        assertEquals(session, TokenVaultCodec.decode(c1, box))
        assertEquals(session, TokenVaultCodec.decode(c2, box))
    }

    @Test
    fun tamperedCiphertextIvOrTruncatedInputReturnsNullWithoutThrowing() {
        val box = JcaAesGcmSecretBox(newAes256Key())
        val session = StoredSession("acc-1", "dev-1", "device-token-secret", "refresh-token-secret", savedAtMs = 100L)
        val encoded = TokenVaultCodec.encode(session, box)
        val raw = java.util.Base64.getUrlDecoder().decode(encoded.removePrefix("v1."))

        // 篡改密文最后一个字节（GCM tag 校验失败）
        val tamperedCt = raw.copyOf()
        tamperedCt[tamperedCt.size - 1] = (tamperedCt[tamperedCt.size - 1].toInt() xor 0x01).toByte()
        val tamperedCtBlob = "v1." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(tamperedCt)
        assertNull(TokenVaultCodec.decode(tamperedCtBlob, box))

        // 篡改 IV（前 12 字节内任意字节）
        val tamperedIv = raw.copyOf()
        tamperedIv[3] = (tamperedIv[3].toInt() xor 0x40).toByte()
        val tamperedIvBlob = "v1." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(tamperedIv)
        assertNull(TokenVaultCodec.decode(tamperedIvBlob, box))

        // 不同密钥解不开
        val otherBox = JcaAesGcmSecretBox(newAes256Key())
        assertNull(TokenVaultCodec.decode(encoded, otherBox))

        // 非规范输入（空/null/前缀错误/非法 base64/过短字节）一律 null 不抛异常
        assertNull(TokenVaultCodec.decode(null, box))
        assertNull(TokenVaultCodec.decode("", box))
        assertNull(TokenVaultCodec.decode("   ", box))
        assertNull(TokenVaultCodec.decode("v2.abcdef", box))
        assertNull(TokenVaultCodec.decode("v1.%%%not-base64%%%", box))
        assertNull(TokenVaultCodec.decode("v1.AAAA", box)) // 字节数 <= IV_BYTES
    }

    @Test
    fun rawSecretBoxSealAndOpenRejectsTamperingViaGCMException() {
        val key = SecretKeySpec(ByteArray(32) { (it + 1).toByte() }, "AES")
        val box = JcaAesGcmSecretBox(key)
        val sealed = box.seal("maltese secret".toByteArray(Charsets.UTF_8))
        assertEquals("maltese secret", String(box.open(sealed), Charsets.UTF_8))
        var threw = false
        try {
            val bad = sealed.copyOf()
            bad[bad.size - 1] = (bad[bad.size - 1].toInt() xor 0x80).toByte()
            box.open(bad)
        } catch (_: Exception) {
            threw = true
        }
        assertTrue("GCM must detect tag corruption", threw)
    }
}
