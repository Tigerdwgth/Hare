package hare.android

import kotlin.random.Random
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** How a notification connection ended or why there was none. */
enum class Ending {
    /** No answer, a broken connection, silence, or an error of the relay. */
    DROPPED,

    /** The phone is on another network, so the connection is most likely dead. */
    NETWORK_CHANGED,

    /** The relay restarts or another entry takes over. */
    RELAY_RESTARTS,

    /** The relay no longer takes this ticket; a newer one may be stored. */
    TICKET_ENDED,

    /** This account has too many connections. */
    SUPERSEDED,

    /** The ticket is good, but the relay is from before this connection existed. */
    RELAY_TOO_OLD;

    /** Whether another network is a reason to try before the pause is over. */
    val networkHelps: Boolean get() = this != SUPERSEDED && this != RELAY_TOO_OLD

    companion object {
        fun ofCloseCode(code: Int): Ending = when (code) {
            1012 -> RELAY_RESTARTS
            4000 -> SUPERSEDED
            4001 -> TICKET_ENDED
            else -> DROPPED
        }
    }
}

/** Where to connect next and after how long. It takes the addresses in turn and waits longer after each round. */
class RetryPlan(private val random: Random = Random.Default) {
    private var turn = 0
    private var failures = 0

    fun choose(origins: List<ServerOrigin>): ServerOrigin = origins[turn % origins.size]

    /** The relay sent its list. */
    fun worked() {
        failures = 0
    }

    /** @param origins how many addresses there are to choose from */
    fun pauseAfter(ending: Ending, origins: Int): Duration = when (ending) {
        Ending.NETWORK_CHANGED -> {
            failures = 0
            Duration.ZERO
        }
        Ending.TICKET_ENDED -> 1.seconds
        Ending.RELAY_RESTARTS -> 1.seconds + 2.seconds * random.nextDouble()
        Ending.SUPERSEDED -> 1.minutes + 30.seconds * random.nextDouble()
        Ending.RELAY_TOO_OLD -> 60.minutes + 10.minutes * random.nextDouble()
        Ending.DROPPED -> {
            turn += 1
            failures += 1
            if (failures % origins != 0) 1.seconds else backoff(failures / origins)
        }
    }

    private fun backoff(round: Int): Duration {
        val pause = 2.seconds * (1 shl (round - 1).coerceAtMost(LONGEST_STEP))
        return minOf(pause, LONGEST) * (0.8 + 0.4 * random.nextDouble())
    }

    private companion object {
        val LONGEST = 10.minutes
        const val LONGEST_STEP = 9
    }
}
