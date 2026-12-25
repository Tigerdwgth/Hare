package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class PostPaceTest {
    /**
     * RateEstimator from Android's source, with the limit of NotificationManagerService.
     * @param gap in seconds, between two notifications on average
     */
    private class System(private val weight: Double, private var gap: Double) {
        private var last = 0L

        private fun gapAt(now: Long) = weight * gap + (1 - weight) * ((now - last) / 1000.0).coerceAtLeast(0.0005)

        fun takesChange(now: Long) = (1.0 / gapAt(now)).toFloat() <= 5f

        fun count(now: Long) {
            gap = gapAt(now)
            last = now
        }
    }

    private val systems = listOf(0.8, 0.7).flatMap { weight -> listOf(0.0, 0.3, 1000.0).map { gap -> System(weight, gap) } }

    @Test
    fun afterThePauseAndroidTakesAChangeWhateverCameBefore() {
        val random = Random(1)
        val pace = PostPace(start = 0)
        var now = 0L
        repeat(500) {
            repeat(random.nextInt(30)) {
                now += random.nextLong(5)
                pace.posted(now)
                val counted = now + random.nextLong(PostPace.COUNTS_WITHIN + 1)
                systems.forEach { it.count(counted) }
            }
            now += pace.pause(now)
            assertTrue("change $it", systems.all { it.takesChange(now) })
            pace.posted(now)
            systems.forEach { it.count(now) }
        }
    }

    @Test
    fun aShorterPauseWouldNotDo() {
        val system = System(weight = 0.8, gap = 0.3)
        repeat(11) { system.count(0) }
        assertTrue(!system.takesChange(800))
        assertTrue(system.takesChange(1_000))
    }

    @Test
    fun aLoneChangeDoesNotWait() {
        val pace = PostPace(start = 0)
        assertEquals("the process before may have posted some", PostPace.GAP, pace.pause(0))
        assertEquals(0, pace.pause(PostPace.GAP))
        pace.posted(10_000)
        assertEquals(PostPace.GAP - 400, pace.pause(10_400))
        assertEquals(0, pace.pause(10_000 + PostPace.GAP))
    }
}
