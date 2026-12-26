package com.maltese.pet.auth

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * Android Keystore AES-256-GCM 密钥盒（硬件支持时自动由 Keystore 后端保护，密钥材料永不导出到应用进程外文件）。
 * 密钥别名固定，卸载应用或清除数据后由系统自动销毁；解密失败由 TokenVault 清除并回到未登录态。
 */
class AndroidKeystoreSecretBox : SecretBox {
    @Volatile private var cachedKey: SecretKey? = null

    private fun obtainKey(): SecretKey {
        cachedKey?.let { return it }
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let {
            cachedKey = it
            return it
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    setUnlockedDeviceRequired(false)
                }
            }
            .build()
        generator.init(spec)
        val key = generator.generateKey()
        cachedKey = key
        return key
    }

    override fun seal(plain: ByteArray): ByteArray {
        val key = obtainKey()
        val cipher = javax.crypto.Cipher.getInstance(JcaAesGcmSecretBox.TRANSFORMATION)
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, key)
        val ct = cipher.doFinal(plain)
        return cipher.iv + ct
    }

    override fun open(sealed: ByteArray): ByteArray {
        val key = obtainKey()
        require(sealed.size > JcaAesGcmSecretBox.IV_BYTES) { "sealed payload too short" }
        val iv = sealed.copyOfRange(0, JcaAesGcmSecretBox.IV_BYTES)
        val ct = sealed.copyOfRange(JcaAesGcmSecretBox.IV_BYTES, sealed.size)
        val cipher = javax.crypto.Cipher.getInstance(JcaAesGcmSecretBox.TRANSFORMATION)
        cipher.init(javax.crypto.Cipher.DECRYPT_MODE, key, javax.crypto.spec.GCMParameterSpec(JcaAesGcmSecretBox.TAG_BITS, iv))
        return cipher.doFinal(ct)
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "maltese_token_vault_aes256_v1"
    }
}

/**
 * 同步可读写的 TokenVault（SharedPreferences 仅存 AES-GCM 密文，同步 commit 保证登录后立即可读）。
 * 所有公开方法均可安全在非 UI 线程调用（内部加锁）。
 */
class TokenVault(
    context: Context,
    private val secretBox: SecretBox = AndroidKeystoreSecretBox(),
) {
    private val appContext = context.applicationContext
    private val lock = Any()

    private fun prefs() = appContext.getSharedPreferences(TokenVaultCodec.PREFS_NAME, Context.MODE_PRIVATE)

    fun readSession(): StoredSession? = synchronized(lock) {
        val raw = prefs().getString(TokenVaultCodec.KEY_SEALED_SESSION, null) ?: return null
        val session = TokenVaultCodec.decode(raw, secretBox)
        if (session == null) {
            // 损坏或密钥失效：直接清除，不反复尝试坏密文
            prefs().edit().remove(TokenVaultCodec.KEY_SEALED_SESSION).commit()
        }
        session
    }

    fun saveSession(session: StoredSession): Boolean = synchronized(lock) {
        val encoded = TokenVaultCodec.encode(session, secretBox)
        prefs().edit().putString(TokenVaultCodec.KEY_SEALED_SESSION, encoded).commit()
    }

    fun clear() {
        synchronized(lock) {
            prefs().edit().remove(TokenVaultCodec.KEY_SEALED_SESSION).commit()
        }
    }

    fun currentDeviceToken(): String? = readSession()?.deviceToken?.takeIf { it.isNotBlank() }
    fun currentRefreshToken(): String? = readSession()?.refreshToken?.takeIf { it.isNotBlank() }
    fun currentAccountId(): String? = readSession()?.accountId?.takeIf { it.isNotBlank() }
    fun currentDeviceId(): String? = readSession()?.deviceId?.takeIf { it.isNotBlank() }
}
