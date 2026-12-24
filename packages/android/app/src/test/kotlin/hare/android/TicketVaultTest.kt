package hare.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** The rules of the ticket store, with a real key, real encryption and a real file. The system's key store is tested on a device. */
class TicketVaultTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val file by lazy { File(folder.root, "tickets.json") }
    private var key = newKey()
    private val vault by lazy { TicketVault(jsonStore(file, emptyMap(), MapSerializer(String.serializer(), String.serializer()))) { key } }

    private fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    private suspend fun save(server: String, token: String) = vault.save(server, Ticket(token, "alice"))

    private suspend fun token(server: String) = vault.read(server)?.token

    @Test
    fun aTicketComesBackAndTheFileDoesNotShowIt() = runBlocking {
        assertNull(vault.read("a"))
        save("a", "secret-one")
        assertEquals("secret-one", token("a"))
        assertEquals("alice", vault.read("a")?.username)
        assertNull(token("b"))
        val text = file.readText()
        assertTrue(text.startsWith("{\"a\":"))
        listOf("secret-one", "alice").forEach { assertFalse(it in text) }
        assertFalse("secret" in vault.read("a").toString())
    }

    @Test
    fun clearDeletesOnlyTheSameTicket() = runBlocking {
        save("a", "first")
        save("b", "first")
        save("a", "second")
        vault.clear("a", "first")
        assertEquals("a newer sign-in stays", "second", token("a"))
        vault.clear("a", "second")
        vault.clear("a", "second")
        assertNull(token("a"))
        assertEquals("another server's sign-in stays", "first", token("b"))
        vault.forget(listOf("b", "c"))
        assertNull(token("b"))
    }

    /** The notification service renews the ticket while a page holds the old one. */
    @Test
    fun signingOutOnThePageReachesARenewedTicketToo() = runBlocking {
        save("a", "first")
        vault.renew("a", "first", Ticket("second", "alice"))
        vault.renew("a", "second", Ticket("third", "alice"))
        assertEquals("third", token("a"))
        vault.renew("a", "first", Ticket("late", "alice"))
        assertEquals("a renewal of a ticket that is gone is dropped", "third", token("a"))
        assertFalse("the relay refused an older one", vault.reject("a", "first"))
        vault.clear("a", "first")
        assertNull(token("a"))
        vault.renew("a", "third", Ticket("fourth", "alice"))
        assertNull("and does not bring a sign-in back", token("a"))

        save("a", "third")
        vault.clear("a", "first")
        assertEquals("a new sign-in is not a renewal", "third", token("a"))
        assertTrue(vault.reject("a", "third"))
        assertNull(token("a"))
    }

    @Test
    fun whoWatchesSeesEveryChange() = runBlocking {
        val seen = mutableListOf<String?>()
        val watching = launch(Dispatchers.Unconfined) { vault.watch("a").collect { seen += it?.token } }
        suspend fun see(vararg tokens: String?) = withTimeout(10_000) { while (seen != tokens.toList()) delay(10) }
        see(null)
        save("a", "first")
        see(null, "first")
        save("b", "other")
        vault.clear("a", "first")
        see(null, "first", null)
        watching.cancel()
    }

    @Test
    fun aTicketOpensOnlyWithItsKeyAndInItsPlace() = runBlocking {
        save("a", "first")
        val sealed = file.readText()
        file.writeText(sealed.replace("\"a\"", "\"b\""))
        val moved = TicketVault(jsonStore(File(folder.root, "moved.json").also { file.copyTo(it) }, emptyMap(), MapSerializer(String.serializer(), String.serializer()))) { key }
        assertNull(moved.read("b"))
        key = newKey()
        assertNull("with a lost key the user signs in again", token("a"))
        save("a", "second")
        assertEquals("second", token("a"))
    }

    @Test
    fun writesFromSeveralPagesDoNotLoseEachOther() = runBlocking {
        (1..20).map { async { save("server-$it", "ticket-$it") } }.awaitAll()
        (1..20).forEach { assertEquals("ticket-$it", token("server-$it")) }
    }

    @Test
    fun aDamagedFileCountsAsEmpty() = runBlocking {
        file.writeText("{\"a\":")
        assertNull(token("a"))
        save("a", "first")
        assertEquals("first", token("a"))
    }
}
