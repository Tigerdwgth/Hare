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
    fun aPageSpeaksOnlyForItsOwnRecord() {
        val known = server("a", plain, "cluster", "alice").copy(label = "Work", notify = true, streams = true)
        val book = ServerBook(listOf(known, server("b", https)), last = "b")
        val after = book.identified("b", info(entries = listOf("https://laptop-a.example.com", "not an address", "https://laptop-a.example.com/")))
        assertEquals("whoever claims to be a server of the user gets nothing from it", known, after["a"])
        assertEquals(server("b", https, "cluster", "alice").copy(entries = listOf(third)), after["b"])
        assertEquals(book, book.identified("gone", info()))
        assertEquals("b", after.twinOf("a")?.id)
        assertEquals("a", after.twinOf("b")?.id)
    }

    @Test
    fun anotherUserOrAnotherServerIsNoTwin() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "bob"), server("x", third, "other", "alice"), server("n", https), server("b", https)))
        assertNull(book.identified("b", info()).twinOf("b"))
        assertNull("two that have not said who they are", book.twinOf("n"))
        assertEquals("the user of a record may change", "a", book.identified("b", info(username = "bob")).twinOf("b")?.id)
    }

    @Test
    fun theUserMakesTwoRecordsOneUnderTheOpenPage() {
        val book = ServerBook(
            listOf(server("a", plain, "cluster", "alice").copy(label = "Work"), server("x", third, "other", "alice"), server("b", https, "cluster", "alice")),
            last = "a",
        )
        val joined = book.joined("b", "a")
        assertEquals(listOf("b", "x"), joined.servers.map { it.id })
        assertEquals("b", joined.last)
        val one = joined.servers.first()
        assertEquals("Work", one.label)
        assertEquals(listOf(https, plain), one.origins)
        assertEquals(https, one.current)
        assertEquals(book, book.joined("b", "gone"))
        assertEquals(book, book.joined("gone", "b"))
    }

    @Test
    fun recordsTheUserKeepsApartStayApart() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "alice"), server("b", https, "cluster", "alice"))).keptApart("b", "a")
        assertNull(book.twinOf("a"))
        assertNull(book.identified("b", info()).twinOf("b"))
        val third = book.copy(servers = book.servers + server("c", third, "cluster", "alice"))
        assertEquals("the answer was about these two", "c", third.twinOf("b")?.id)
    }

    @Test
    fun notificationsStayOnWhenRecordsBecomeOne() {
        val book = ServerBook(listOf(server("a", plain, "cluster", "alice"), server("b", https))).notifying("a", true)
        val identified = book.identified("b", info().copy(features = listOf("show/1", NOTIFY_STREAM)))
        assertFalse("not before the user has said so", identified["b"]?.watched == true)
        val one = identified.joined("b", "a").servers.single()
        assertTrue(one.watched)
        assertFalse("not with a relay that cannot", book.identified("b", info()).joined("b", "a").servers.single().watched)
        assertFalse(ServerBook(listOf(one)).notifying("b", false).servers.single().watched)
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
