package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class TicketLifeTest {
    private fun ticket(payload: String) = "e30." + Base64.getUrlEncoder().withoutPadding().encodeToString(payload.toByteArray()) + ".c2ln"

    @Test
    fun aTicketIsRenewedInItsLastTwentyDays() {
        val day = 86_400_000L
        val now = 1_798_000_000_000
        fun lasting(days: Int) = ticket("""{"username":"小明","exp":${(now + days * day) / 1000},"tv":0}""")
        assertEquals(now + 30 * day, TicketLife.expiresAt(lasting(30)))
        assertFalse(TicketLife.needsRenewal(lasting(30), now))
        assertFalse(TicketLife.needsRenewal(lasting(20), now))
        assertTrue(TicketLife.needsRenewal(lasting(19), now))
        assertTrue(TicketLife.needsRenewal(lasting(-1), now))
    }

    @Test
    fun aTextWithoutAnEndIsLeftAlone() {
        for (text in listOf("", "sample-ticket", "a.b.c", "a.%.c", ticket("[]"), ticket("{}"), ticket("""{"exp":"soon"}"""))) {
            assertNull(text, TicketLife.expiresAt(text))
            assertFalse(text, TicketLife.needsRenewal(text, 0))
        }
    }
}
