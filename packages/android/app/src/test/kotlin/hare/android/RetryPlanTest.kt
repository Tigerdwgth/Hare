package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

class RetryPlanTest {
    private val first = checkNotNull(ServerOrigin.parse("https://workbox.example.com"))
    private val second = checkNotNull(ServerOrigin.parse("https://laptop-a.example.com"))
    private val plan = RetryPlan(Random(1))

    private fun assertBetween(from: Duration, to: Duration, actual: Duration) = assertTrue("$actual is not within $from and $to", actual in from..to)

    @Test
    fun aServerThatStaysAwayIsAskedLessAndLess() {
        for (expected in listOf(2, 4, 8, 16, 32, 64, 128, 256, 512, 600, 600, 600)) {
            assertBetween(expected.seconds * 0.8, expected.seconds * 1.2, plan.pauseAfter(Ending.DROPPED, origins = 1))
        }
        repeat(100) { plan.pauseAfter(Ending.DROPPED, origins = 1) }
        assertBetween(8.minutes, 12.minutes, plan.pauseAfter(Ending.DROPPED, origins = 1))
        plan.worked()
        assertBetween(1.6.seconds, 2.4.seconds, plan.pauseAfter(Ending.DROPPED, origins = 1))
    }

    @Test
    fun theAddressesTakeTurnsAndTheOneThatWorksStays() {
        val origins = listOf(first, second)
        assertEquals(first, plan.choose(origins))
        assertEquals(1.seconds, plan.pauseAfter(Ending.DROPPED, origins.size))
        assertEquals(second, plan.choose(origins))
        assertBetween(1.6.seconds, 2.4.seconds, plan.pauseAfter(Ending.DROPPED, origins.size))
        assertEquals(first, plan.choose(origins))
        plan.pauseAfter(Ending.DROPPED, origins.size)
        plan.worked()
        for (ending in listOf(Ending.RELAY_RESTARTS, Ending.NETWORK_CHANGED, Ending.TICKET_ENDED)) plan.pauseAfter(ending, origins.size)
        assertEquals(second, plan.choose(origins))
        assertEquals("fewer addresses than before", first, plan.choose(listOf(first)))
    }

    @Test
    fun aReasonToWaitIsRespectedAndAnotherNetworkIsTriedAtOnce() {
        assertBetween(1.seconds, 3.seconds, plan.pauseAfter(Ending.ofCloseCode(1012), 1))
        assertBetween(1.minutes, 1.5.minutes, plan.pauseAfter(Ending.ofCloseCode(4000), 1))
        assertEquals(1.seconds, plan.pauseAfter(Ending.ofCloseCode(4001), 1))
        assertBetween(60.minutes, 70.minutes, plan.pauseAfter(Ending.RELAY_TOO_OLD, 1))
        listOf(1000, 1006, 1011, 4999).forEach { assertEquals(Ending.DROPPED, Ending.ofCloseCode(it)) }
        assertEquals(listOf(Ending.SUPERSEDED, Ending.RELAY_TOO_OLD), Ending.entries.filterNot { it.networkHelps })

        repeat(5) { plan.pauseAfter(Ending.DROPPED, 1) }
        assertEquals(Duration.ZERO, plan.pauseAfter(Ending.NETWORK_CHANGED, 1))
        assertBetween(1.6.seconds, 2.4.seconds, plan.pauseAfter(Ending.DROPPED, 1))
    }
}
