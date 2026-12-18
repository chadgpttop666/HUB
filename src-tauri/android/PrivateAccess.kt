package local.hub.mobile2

import android.app.Activity
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class AccessArgs {
    var op: String = ""
    var value: String = ""
}

internal object PrivateAccess {
    private const val DEVICE = "hub-device-v1"
    private const val BIO = "hub-biometric-v1"
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    @Synchronized private fun cipher(alias: String, data: ByteArray?): Cipher {
        check(Build.VERSION.SDK_INT >= 23)
        val key = store().getKey(alias, null) as? SecretKey ?: run {
            check(data == null)
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            if (alias == BIO) spec.setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(spec.build())
            }.generateKey()
        }
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            if (data == null) init(Cipher.ENCRYPT_MODE, key)
            else init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, data.copyOfRange(0,12)))
        }
    }

    private fun finish(c: Cipher, encrypted: ByteArray?, input: String): String =
        if (encrypted == null) Base64.encodeToString(c.iv + c.doFinal(input.toByteArray()), Base64.NO_WRAP)
        else String(c.doFinal(encrypted,12,encrypted.size-12), Charsets.UTF_8)

    fun invoke(activity: Activity, call: Invoke) {
        fun fail() = call.reject("Ключ Android недоступен или вход отменён. Используйте пароль Хаба.")
        fun reply(answer: String) = call.resolve(JSObject().apply { put("value", answer) })
        try {
            val args = call.parseArgs(AccessArgs::class.java)
            val bio = args.op.startsWith("bio")
            val encrypted = if (args.op.endsWith("Open")) Base64.decode(args.value, Base64.NO_WRAP) else null
            val c = cipher(if (bio) BIO else DEVICE, encrypted)
            if (!bio) { reply(finish(c, encrypted, args.value)); return }
            if (Build.VERSION.SDK_INT < 28) { fail(); return }
            activity.runOnUiThread {
                try {
                    BiometricPrompt.Builder(activity).setTitle(if (encrypted == null) "Включить вход в Хаб" else "Войти в Хаб")
                        .setNegativeButton("Отмена",activity.mainExecutor) { _, _ -> fail() }.build()
                        .authenticate(BiometricPrompt.CryptoObject(c), CancellationSignal(), activity.mainExecutor,
                            object: BiometricPrompt.AuthenticationCallback() {
                                override fun onAuthenticationError(code: Int, message: CharSequence) { fail() }
                                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                                    try { reply(finish(result.cryptoObject!!.cipher!!,encrypted,args.value)) }
                                    catch (_: Exception) { fail() }
                                }
                            })
                } catch (_: Exception) { fail() }
            }
        } catch (_: Exception) { fail() }
    }
}
