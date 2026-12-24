package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AddressInputTest {
    private fun candidates(text: String) = AddressInput.candidates(text).map { it.text }

    @Test
    fun withoutASchemeHttpsComesFirst() {
        assertEquals(listOf("https://workbox:3000", "http://workbox:3000"), candidates(" workbox:3000/m "))
        assertEquals(listOf("https://hare.example.com", "http://hare.example.com"), candidates("hare.example.com"))
        assertEquals(listOf("https://[fd7a:115c:a1e0::1]:3000", "http://[fd7a:115c:a1e0::1]:3000"), candidates("[fd7a:115c:a1e0::1]:3000"))
    }

    @Test
    fun aWrittenSchemeIsTheOnlyOneTried() {
        assertEquals(listOf("https://hare.example.com"), candidates("https://hare.example.com/m"))
        assertEquals(listOf("http://hare.example.com"), candidates("http://hare.example.com"))
    }

    @Test
    fun whatIsNotAnAddressIsNotTried() {
        listOf("", "   ", "ftp://workbox", "javascript:alert(1)", "alice@example.com", "https://alice:secret@workbox", "work box", "https://")
            .forEach { assertEquals(it, emptyList<String>(), candidates(it)) }
    }

    @Test
    fun codesHoldTheAddressOfAPageOrALink() {
        assertEquals("https://hare.example.com", AddressInput.fromCode("https://hare.example.com/m"))
        assertEquals("http://100.64.0.10:3000", AddressInput.fromCode("hare://add?url=http%3A%2F%2F100.64.0.10%3A3000%2Fm"))
        listOf("hello", "WIFI:S:home;T:WPA;P:secret;;", "mailto:alice@example.com", "hare://open?server=x", "hare:add").forEach { assertNull(it, AddressInput.fromCode(it)) }
    }

    @Test
    fun linksShowTheWholeHostAndNothingAfterIt() {
        mapOf(
            "hare://add?url=https%3A%2F%2Fhare.example.com%2Fm%3Fopen%3Da" to "https://hare.example.com",
            "hare://add?url=https://hare.example.com/m" to "https://hare.example.com",
            "hare://add/?url=workbox:3000" to "workbox:3000",
            "hare://add?url=hare.example.org/hare.example.com" to "hare.example.org",
            "hare://add?url=h%D0%B0re.example.com" to "xn--hre-6cd.example.com",
            "hare://add?url=https://h%D0%B0re.example.com" to "https://xn--hre-6cd.example.com",
            "hare://add?url=https://hare.example.com.example.org/hare.example.com" to "https://hare.example.com.example.org",
        ).forEach { (link, filled) -> assertEquals(link, filled, AddressInput.fromLink(link)) }
        listOf(
            "hare://add", "hare://add?url=", "hare://add?url=javascript:alert(1)", "hare://add?url=https://alice:secret@workbox",
            "hare://open?url=https://hare.example.com", "https://add?url=https://hare.example.com",
        ).forEach { assertNull(it, AddressInput.fromLink(it)) }
    }
}
