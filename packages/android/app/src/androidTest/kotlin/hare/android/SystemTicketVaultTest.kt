package hare.android

import androidx.datastore.dataStoreFile
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore

/** The ticket store with the phone's own key store. */
@RunWith(AndroidJUnit4::class)
class SystemTicketVaultTest {
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    @After
    fun forget() = runBlocking { app.tickets.forget(listOf("a")) }

    @Test
    fun aTicketIsEncryptedWithAKeyThatCannotBeRead() = runBlocking {
        app.tickets.save("a", Ticket("secret-one", "alice"))
        assertEquals("secret-one", app.tickets.read("a")?.token)
        assertNull("the key does not leave the key store", keys.getKey(TicketVault.KEY_ALIAS, null).encoded)
        val file = app.dataStoreFile("tickets.json").readText()
        assertTrue(file.contains("\"a\""))
        assertFalse(file.contains("secret-one"))
        app.tickets.clear("a", "another")
        assertEquals("secret-one", app.tickets.read("a")?.token)
        app.tickets.clear("a", "secret-one")
        assertNull(app.tickets.read("a"))
    }

    @Test
    fun aLostKeyMeansSigningInAgain() = runBlocking {
        app.tickets.save("a", Ticket("secret-one", "alice"))
        keys.deleteEntry(TicketVault.KEY_ALIAS)
        assertNull(app.tickets.read("a"))
        app.tickets.save("a", Ticket("secret-two", "alice"))
        assertEquals("secret-two", app.tickets.read("a")?.token)
    }
}
