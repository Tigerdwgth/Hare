package hare.android

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerBookTest {
    private fun origin(address: String) = checkNotNull(ServerOrigin.parse(address))

    private val plain = origin("http://100.64.0.10:3000")
    private val https = origin("https://hare.example.com")
    private val third = origin("https://laptop-a.example.com")

    private fun server(id: String, origin: ServerOrigin, serverId: String? = null, username: String? = null) =
        Server(id, serverId = serverId, username = username, origins = listOf(origin), current = origin)

    private fun info(serverId: String = "cluster", username: String = "alice", entries: List<String> = emptyList()) =
        ServerInfo(serverId, username, features = emptyList(), entries)

    @Test
    fun anAnswerSavesTheServerAndMakesItTheFirstToOpen() {
        val book = ServerBook().opened(server("a", plain), plain)
        assertEquals(listOf(server("a", plain)), book.servers)
        assertEquals("a", book.lastServer?.id)
        val moved = book.opened(server("a", plain), https)
        assertEquals(listOf(plain, https), moved.servers.single().origins)
        assertEquals(https, moved.servers.single().current)
        assertEquals("a", moved.at(plain)?.id)
        assertNull(moved.at(third))
    }

    @Test
    fun theSameServerAndUserBecomeOneRecordUnderTheOpenPage() {
        val book = ServerBook(
            listOf(server("a", plain, "cluster", "alice").copy(label = "Work"), server("x", third, "other", "alice"), server("b", https)),
            last = "a",
        )
        val merged = book.identified("b", info(entries = listOf("https://laptop-a.example.com", "not an address", "https://laptop-a.example.com/")))
        assertEquals(listOf("b", "x"), merged.servers.map { it.id })
        val one = merged.servers.first()
        assertEquals("Work", one.label)
        assertEquals(listOf(https, plain), one.origins)
        assertEquals(https, one.current)
        assertEquals(listOf(third), one.entries)
        assertEquals(listOf(plain, third), one.othersThan(https))
    }

    @Test
    fun anotherUserOrAnotherServerStaysApart() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "bob"), server("x", third, "other", "alice"), server("n", https), server("b", https)))
        assertEquals(listOf("a", "x", "n", "b"), book.identified("b", info()).servers.map { it.id })
        assertEquals(book, book.identified("gone", info()))
    }

    @Test
    fun aRecordFollowsTheUserWhoSignsIn() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "alice"), server("b", https, "cluster", "bob")))
        val merged = book.identified("a", info(username = "bob"))
        assertEquals(listOf("a"), merged.servers.map { it.id })
        assertEquals("bob", merged.servers.single().username)
    }

    @Test
    fun notificationsStayOnWhenRecordsBecomeOne() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "alice"), server("b", https))).notifying("a", true)
        val merged = book.identified("b", info().copy(features = listOf("show/1", NOTIFY_STREAM))).servers.single()
        assertTrue(merged.watched)
        assertFalse("not with a relay that cannot", book.identified("a", info())["a"]?.watched == true)
        assertFalse(ServerBook(listOf(merged)).notifying("b", false).servers.single().watched)
    }

    @Test
    fun notificationsComeOnlyFromAddressesTheUserAgreedTo() {
        val record = server("a", https).copy(origins = listOf(plain, third, https), entries = listOf(origin("https://bob.example.com")))
        assertEquals("never from https to http", listOf(https, third), record.notifyOrigins)
        assertEquals(listOf(plain, third, https), record.copy(current = plain).notifyOrigins)
    }

    @Test
    fun renamingAndRemoving() {
        val book = ServerBook(listOf(server("a", plain), server("b", https)), last = "a")
        assertEquals("Home", book.renamed("a", " Home ").servers.first().name)
        assertEquals("100.64.0.10:3000", book.renamed("a", "Home").renamed("a", " ").servers.first().name)
        assertEquals(ServerBook(listOf(server("b", https)), last = null), book.without("a"))
        assertEquals("a", book.without("b").last)
    }

    @Test
    fun theFileKeepsEverything() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "alice").copy(label = "Work", entries = listOf(https), streams = true, notify = true)), last = "a")
        assertEquals(book, Json.decodeFromString<ServerBook>(Json.encodeToString(book)))
    }
}
