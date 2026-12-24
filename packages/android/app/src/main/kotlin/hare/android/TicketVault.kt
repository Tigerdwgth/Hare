package hare.android

import android.os.Build
import android.security.KeyStoreException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import androidx.datastore.core.DataStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A sign-in. Not a data class: its text form must not show the token. */
@Serializable
class Ticket(val token: String, val username: String) {
    init {
        // It goes into a request header. A page can send any text, and OkHttp throws at what does not belong in one.
        require(TOKEN.matches(token)) { "not a bearer token" }
    }
}

/** RFC 6750, section 2.1. Those of the relay are a few hundred characters long. */
private val TOKEN = Regex("[A-Za-z0-9._~+/-]{1,4096}={0,2}")

/** The system's key store failed. That may pass, so the tickets and their key stay as they are. */
class KeyStoreTrouble(cause: Exception) : IOException("the key store failed", cause)

/**
 * The sign-in of each server, encrypted with a key that never leaves the system's key store, and never kept in plain text.
 * A ticket whose key is gone counts as missing, so the user signs in again. Every function that encrypts or decrypts
 * throws [KeyStoreTrouble] when the key store does not do it now: the ticket is still there then.
 */
class TicketVault(private val store: DataStore<Map<String, String>>, private val key: () -> SecretKey) {

    /** Tickets the stored one was renewed from. The open page still holds an older one when the notification service renewed it. */
    private val renewedFrom = ConcurrentHashMap<String, Set<String>>()

    suspend fun read(server: String): Ticket? = withContext(Dispatchers.IO) { store.data.first()[server]?.let { open(server, it) } }

    /** Whether a ticket is stored, without decrypting it. */
    suspend fun has(server: String): Boolean = server in store.data.first()

    /** The stored ticket now and after every change; null while there is none. */
    fun watch(server: String): Flow<Ticket?> =
        store.data.map { it[server] }.distinctUntilChanged().map { stored -> stored?.let { open(server, it) } }.flowOn(Dispatchers.IO)

    suspend fun save(server: String, ticket: Ticket) {
        withContext(Dispatchers.IO) {
            val sealed = seal(server, ticket)
            store.updateData {
                renewedFrom.remove(server)
                it + (server to sealed)
            }
        }
    }

    /** Puts [ticket] in the place of [old], unless the user signed out or in again meanwhile. */
    suspend fun renew(server: String, old: String, ticket: Ticket) {
        withContext(Dispatchers.IO) {
            val sealed = seal(server, ticket)
            store.updateData { all ->
                if (token(all, server) != old) return@updateData all
                renewedFrom.merge(server, setOf(old)) { older, newer -> older + newer }
                all + (server to sealed)
            }
        }
    }

    /** The user signed out on a page that holds [token]. A newer sign-in stays, but not a mere renewal of this one. */
    suspend fun clear(server: String, token: String) {
        delete(server) { it == token || token in renewedFrom[server].orEmpty() }
    }

    /** The relay refused [token]. Returns whether it was still the stored one. */
    suspend fun reject(server: String, token: String): Boolean = delete(server) { it == token }

    private suspend fun delete(server: String, condition: (String) -> Boolean): Boolean = withContext(Dispatchers.IO) {
        var deleted = false
        store.updateData { all ->
            deleted = token(all, server)?.let(condition) == true
            if (deleted) all - server else all
        }
        deleted
    }

    private fun token(all: Map<String, String>, server: String): String? = all[server]?.let { open(server, it) }?.token

    suspend fun forget(servers: Collection<String>) {
        store.updateData { it - servers.toSet() }
    }

    /**
     * Forgets the tickets of all servers but these. [servers] is asked while no ticket can be saved. A server is saved before
     * its ticket, so one that is being added meanwhile keeps its own.
     */
    suspend fun keepOnly(servers: suspend () -> Set<String>) {
        store.updateData { all -> servers().let { known -> all.filterKeys { it in known } } }
    }

    // The server's id is authenticated too, so a ticket moved to another server's place in the file does not open.
    private fun seal(server: String, ticket: Ticket): String = withKeyStore {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(server.encodeToByteArray())
        val iv = cipher.iv
        Base64.getEncoder().encodeToString(iv + cipher.doFinal(Json.encodeToString(ticket).encodeToByteArray()))
    }

    /** Null when no later try can decrypt it either. */
    private fun open(server: String, stored: String): Ticket? = withKeyStore {
        try {
            val bytes = Base64.getDecoder().decode(stored)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
            cipher.updateAAD(server.encodeToByteArray())
            Json.decodeFromString<Ticket>(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES).decodeToString())
        } catch (sealedWithAnotherKey: AEADBadTagException) {
            null
        } catch (keyIsGone: KeyPermanentlyInvalidatedException) {
            null
        } catch (notATicket: IllegalArgumentException) {
            null
        }
    }

    private inline fun <T> withKeyStore(work: () -> T): T = try {
        work()
    } catch (failed: GeneralSecurityException) {
        throw KeyStoreTrouble(failed)
    } catch (failed: ProviderException) {
        throw KeyStoreTrouble(failed)
    }

    companion object {
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128
        private const val KEY_STORE = "AndroidKeyStore"
        const val KEY_ALIAS = "tickets"

        /**
         * Whether the key can never be used again. An invalidated one is reported without a cause. Any other error has one,
         * which may be that the key store did not answer; what it was can be asked since Android 13 only. Before that the
         * key is kept.
         */
        fun isLost(error: UnrecoverableKeyException): Boolean {
            val cause = error.cause ?: return true
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || cause !is KeyStoreException) return false
            return cause.numericErrorCode == KeyStoreException.ERROR_KEY_CORRUPTED || cause.numericErrorCode == KeyStoreException.ERROR_KEY_DOES_NOT_EXIST
        }

        /** The key in the system's key store, made on first use. */
        @Synchronized
        fun systemKey(): SecretKey {
            val keys = KeyStore.getInstance(KEY_STORE).apply { load(null) }
            try {
                keys.getKey(KEY_ALIAS, null)?.let { return it as SecretKey }
            } catch (error: UnrecoverableKeyException) {
                // Without its key every stored ticket is lost, so it goes only when it is of no use any more.
                if (!isLost(error)) throw error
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
