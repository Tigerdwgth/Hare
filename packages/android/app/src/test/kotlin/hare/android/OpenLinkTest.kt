package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OpenLinkTest {
    @Test
    fun aLinkSurvivesTheWayThroughItsAddress() {
        for (session in listOf(SessionRef("workbox", "notes"), SessionRef("laptop-a", "a::b"), SessionRef("workbox", "中文 & 100% #1+?=/"), null)) {
            val link = OpenLink("Zm9v_YmFy-Ig", session)
            assertEquals(link, OpenLink.parse(link.address))
        }
        assertEquals(OpenLink("x", SessionRef("workbox", "notes")), OpenLink.parse("hare://open?server=x&open=workbox%3A%3Anotes"))
    }

    @Test
    fun otherLinksAreNotForIt() {
        for (link in listOf("", "hare://add?url=https://hare.example.com", "hare://open", "hare://open?open=workbox::notes", "https://open/?server=x", "hare:open?server=x")) {
            assertNull(link, OpenLink.parse(link))
        }
        assertEquals("half a session is none", OpenLink("x", null), OpenLink.parse("hare://open?server=x&open=workbox"))
        assertEquals(OpenLink("x", null), OpenLink.parse("hare://open?server=x&open=::notes"))
    }

    @Test
    fun aLinkNamesARecordOrTheServerItself() {
        val origin = checkNotNull(ServerOrigin.parse("https://hare.example.com"))
        val alice = Server("a", serverId = "cluster", username = "alice", origins = listOf(origin), current = origin)
        val bob = alice.copy(id = "b", username = "bob")
        val book = ServerBook(listOf(alice, bob), last = "b")
        assertEquals(alice, book.named(OpenLink("a", null)))
        assertEquals("the account used last", bob, book.named(OpenLink("cluster", null)))
        assertEquals(alice, book.copy(last = null).named(OpenLink("cluster", null)))
        assertNull(book.named(OpenLink("other", null)))
    }
}
