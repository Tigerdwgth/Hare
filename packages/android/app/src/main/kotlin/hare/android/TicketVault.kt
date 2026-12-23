package hare.android

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.datastore.core.DataStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A sign-in. Not a data class: its text form must not show the token. */
@Serializable
class Ticket(val token: String, val username: String)

/**
 * The sign-in of each server, encrypted with a key that never leaves the system's key store. A ticket that cannot be
 * decrypted counts as missing, so the user signs in again; it is never kept in plain text.
 */
class TicketVault(private val store: DataStore<Map<String, String>>, private val key: () -> SecretKey) {

    suspend fun read(server: String): Ticket? = withContext(Dispatchers.IO) { store.data.first()[server]?.let { open(server, it) } }

    suspend fun save(server: String, ticket: Ticket) {
        withContext(Dispatchers.IO) {
            val sealed = seal(server, ticket)
            store.updateData { it + (server to sealed) }
        }
    }

    /** Deletes the ticket only when it is still [token]: a newer sign-in stays. */
    suspend fun clear(server: String, token: String) {
        withContext(Dispatchers.IO) {
            store.updateData { all -> if (all[server]?.let { open(server, it) }?.token == token) all - server else all }
        }
    }

    suspend fun forget(servers: Collection<String>) {
        store.updateData { it - servers.toSet() }
    }

    // The server's id is authenticated too, so a ticket moved to another server's place in the file does not open.
    private fun seal(server: String, ticket: Ticket): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(server.encodeToByteArray())
        val iv = cipher.iv
        return Base64.getEncoder().encodeToString(iv + cipher.doFinal(Json.encodeToString(ticket).encodeToByteArray()))
    }

    private fun open(server: String, stored: String): Ticket? = try {
        val bytes = Base64.getDecoder().decode(stored)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        cipher.updateAAD(server.encodeToByteArray())
        Json.decodeFromString<Ticket>(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES).decodeToString())
    } catch (undecryptable: GeneralSecurityException) {
        null
    } catch (keyStoreTrouble: ProviderException) {
        null
    }

    companion object {
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128
        private const val KEY_STORE = "AndroidKeyStore"
        const val KEY_ALIAS = "tickets"

        /** The key in the system's key store, made on first use. */
        @Synchronized
        fun systemKey(): SecretKey {
            val keys = KeyStore.getInstance(KEY_STORE).apply { load(null) }
            try {
                keys.getKey(KEY_ALIAS, null)?.let { return it as SecretKey }
            } catch (lost: UnrecoverableKeyException) {
                keys.deleteEntry(KEY_ALIAS)
            }
            val use = KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEY_STORE).run {
                init(use)
                generateKey()
            }
        }
    }
}
