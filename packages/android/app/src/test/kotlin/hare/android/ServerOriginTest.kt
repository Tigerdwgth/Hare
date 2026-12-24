package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerOriginTest {
    private fun origin(address: String) = checkNotNull(ServerOrigin.parse(address)) { address }

    @Test
    fun addressesPeopleType() {
        mapOf(
            "https://hare.example.com" to "https://hare.example.com",
            "https://hare.example.com:443/" to "https://hare.example.com",
            "  HTTP://Workbox:3000/m?open=a#b \n" to "http://workbox:3000",
            "http://10.0.2.2:3000/m" to "http://10.0.2.2:3000",
            "http://192.0.2.7:80" to "http://192.0.2.7",
            "http://[fd7a:115c:a1e0::1]:3000" to "http://[fd7a:115c:a1e0::1]:3000",
        ).forEach { (typed, text) -> assertEquals(typed, text, ServerOrigin.parse(typed)?.text) }
        assertEquals("http://workbox:3000/m", origin("http://workbox:3000/preview/x").page)
        assertEquals("workbox:3000", origin("http://workbox:3000").name)
    }

    @Test
    fun rejectsWhatIsNotAServerAddress() {
        listOf("", "null", "workbox", "workbox:3000", "ftp://workbox", "http://", "javascript:alert(1)", "http://alice:secret@workbox", "http://work box")
            .forEach { assertNull(it, ServerOrigin.parse(it)) }
    }

    @Test
    fun schemeHostAndPortAllCount() {
        val origin = origin("https://hare.example.com")
        assertEquals(origin, origin("https://HARE.example.com:443"))
        assertNotEquals(origin, origin("http://hare.example.com:443"))
        assertNotEquals(origin, origin("https://hare.example.com:8443"))
        assertNotEquals(origin, origin("https://hare.example.com.example.org"))
    }

    @Test
    fun plainHttpIsFineOnlyInsideATailnet() {
        val inside = listOf(
            "http://100.64.0.0", "http://100.100.1.2:3000", "http://100.127.255.255",
            "http://[fd7a:115c:a1e0::1]:3000", "http://[FD7A:115C:A1E0:ab12::7]", "http://workbox.tail1234.ts.net:3000",
        )
        val outside = listOf(
            "http://100.63.255.255", "http://100.128.0.0", "http://192.0.2.7", "http://10.0.2.2:3000", "http://127.0.0.1", "http://workbox:3000",
            "http://[fd7a:115c:a1e1::1]", "http://[2001:db8::1]", "http://ts.net", "http://evilts.net", "http://workbox.ts.net.example.com",
            "http://100.64.0.1.example.com", "http://100.064.0.1", "http://100.64.1", "http://hare.example.com",
        )
        inside.forEach { assertEquals(it, false, origin(it).readableOnTheWay) }
        outside.forEach { assertEquals(it, true, origin(it).readableOnTheWay) }
        outside.map { it.replace("http:", "https:") }.forEach { assertEquals(it, false, origin(it).readableOnTheWay) }
    }
}
