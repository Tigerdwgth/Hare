package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerOriginTest {
    @Test
    fun addressesPeopleType() {
        mapOf(
            "https://hare.example.com" to "https://hare.example.com",
            "https://hare.example.com:443/" to "https://hare.example.com",
            "  HTTP://Workbox:3000/m?open=a#b \n" to "http://workbox:3000",
            "http://10.0.2.2:3000/m" to "http://10.0.2.2:3000",
            "http://192.0.2.7:80" to "http://192.0.2.7",
            "http://[fd7a:115c:a1e0::1]:3000" to "http://[fd7a:115c:a1e0::1]:3000",
        ).forEach { (typed, origin) -> assertEquals(typed, origin, ServerOrigin.parse(typed)?.text) }
        assertEquals("http://workbox:3000/m", ServerOrigin.parse("http://workbox:3000/preview/x")?.page)
    }

    @Test
    fun rejectsWhatIsNotAServerAddress() {
        listOf("", "null", "workbox", "workbox:3000", "ftp://workbox", "http://", "javascript:alert(1)", "http://alice:secret@workbox", "http://work box")
            .forEach { assertNull(it, ServerOrigin.parse(it)) }
    }

    @Test
    fun schemeHostAndPortAllCount() {
        val origin = ServerOrigin.parse("https://hare.example.com")
        assertEquals(origin, ServerOrigin.parse("https://HARE.example.com:443"))
        assertNotEquals(origin, ServerOrigin.parse("http://hare.example.com:443"))
        assertNotEquals(origin, ServerOrigin.parse("https://hare.example.com:8443"))
        assertNotEquals(origin, ServerOrigin.parse("https://hare.example.com.example.org"))
    }
}
