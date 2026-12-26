package com.maltese.pet.auth

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import com.maltese.pet.sync.SyncJson

/** 本地保存的登录会话（包含设备令牌与刷新令牌，绝不以明文写入磁盘）。 */
@Serializable
data class StoredSession(
    val accountId: String,
    val deviceId: String,
    val deviceToken: String,
    val refreshToken: String,
    val savedAtMs: Long = 0L,
)

/** 对称加密盒抽象：Android 端由 Keystore AES-GCM 密钥实现；单测用 JCA AES-GCM 密钥实现验证真实加解密与防篡改。 */
interface SecretBox {
    fun seal(plain: ByteArray): ByteArray // 返回 iv || ciphertext
    fun open(sealed: ByteArray): ByteArray
}

/** JCA AES-GCM 实现（AES-256-GCM，96-bit 随机 IV，128-bit tag）；Android Keystore 层同样委托此算法参数。 */
class JcaAesGcmSecretBox(
    private val secretKey: SecretKey,
    private val random: SecureRandom = SecureRandom(),
) : SecretBox {
    override fun seal(plain: ByteArray): ByteArray {
        val iv = ByteArray(IV_BYTES).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey, GCMParameterSpec(TAG_BITS, iv))
        val ct = cipher.doFinal(plain)
        return iv + ct
    }

    override fun open(sealed: ByteArray): ByteArray {
        require(sealed.size > IV_BYTES) { "sealed payload too short" }
        val iv = sealed.copyOfRange(0, IV_BYTES)
        val ct = sealed.copyOfRange(IV_BYTES, sealed.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(TAG_BITS, iv))
        return cipher.doFinal(ct)
    }

    companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/**
 * TokenVault 编解码（纯 Kotlin/JCA，可 JVM 单测）：
 * 密文格式 = `v1.<base64url(iv+ct)>`，无填充、不包含任何账号/令牌明文。
 */
object TokenVaultCodec {
    const val VERSION_PREFIX = "v1."
    const val PREFS_NAME = "maltese_auth_vault"
    const val KEY_SEALED_SESSION = "sealed_session_v1"

    fun encode(session: StoredSession, box: SecretBox): String {
        val plain = SyncJson.encodeToString(StoredSession.serializer(), session).toByteArray(Charsets.UTF_8)
        val sealed = box.seal(plain)
        return VERSION_PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(sealed)
    }

    /** 解密失败（密钥失效/密文被篡改/格式损坏）时返回 null，绝不抛异常崩溃，由上层清除损坏条目并回到未登录态。 */
    fun decode(blob: String?, box: SecretBox): StoredSession? {
        if (blob.isNullOrBlank() || !blob.startsWith(VERSION_PREFIX)) return null
        return try {
            val bytes = Base64.getUrlDecoder().decode(blob.removePrefix(VERSION_PREFIX))
            val plain = box.open(bytes)
            val session = SyncJson.decodeFromString(StoredSession.serializer(), plain.toString(Charsets.UTF_8))
            if (session.accountId.isBlank() || session.deviceToken.isBlank() || session.refreshToken.isBlank()) null else session
        } catch (_: Exception) {
            null
        }
    }

    fun sha256Hex(value: String): String =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}
