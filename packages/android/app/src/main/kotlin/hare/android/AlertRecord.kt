package hare.android

import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds

/** An item to notify about. A quiet one appears without sound. */
data class AlertPost(val item: PendingItem, val quiet: Boolean)

/**
 * What the app remembers of one server's list, so that a new connection, a restart or a reboot does not notify about the
 * same thing twice. The rules are in docs/notifications.md, section 7.2. Times are milliseconds since 1970.
 */
@Serializable
data class AlertRecord(
    /** Whose list it is. */
    val username: String,
    /** The last message of the relay, of any kind. */
    val heardAt: Long,
    /** False until the first list after notifications were turned on: what is waiting then is old news. */
    val started: Boolean = false,
    /** The keys of the last list. */
    val listed: Set<String> = emptySet(),
    val seen: Map<String, Seen> = emptyMap(),
) {
    /** One reason of one session. */
    @Serializable
    data class Seen(
        /** When the session got into that state; the relay's or the dev machine's clock. */
        val at: Long,
        /** When it was last in a list. */
        val listedAt: Long,
        /** When the phone last made a sound for it. */
        val soundedAt: Long? = null,
    )

    data class Outcome(val record: AlertRecord, val posts: List<AlertPost>)

    /**
     * Compares the relay's list with this record.
     * @param sameConnection the last list came on this connection too
     * @param viewed the session on screen
     */
    fun next(items: List<PendingItem>, now: Long, sameConnection: Boolean, viewed: SessionRef?): Outcome {
        val posts = items.filter { it.session != viewed }.mapNotNull {
            when {
                isNews(it, sameConnection) -> AlertPost(it, quiet = soundedRecently(it, now))
                isBack(it) -> AlertPost(it, quiet = true)
                else -> null
            }
        }
        val loud = posts.filterNot { it.quiet }.mapTo(mutableSetOf()) { it.item.key }
        val current = items.associate { it.key to Seen(it.at, listedAt = now, soundedAt = if (it.key in loud) now else seen[it.key]?.soundedAt) }
        // Kept for a while: a dev machine that was offline comes back with the same times.
        val gone = seen.filter { (key, last) -> key !in current && now - last.listedAt < MEMORY.inWholeMilliseconds }
        return Outcome(copy(heardAt = now, started = true, listed = current.keys, seen = gone + current), posts)
    }

    private fun isNews(item: PendingItem, sameConnection: Boolean): Boolean {
        val last = seen[item.key]
        return when {
            !started -> false
            last?.at == item.at -> false
            // Of two questions the later one was answered first.
            last != null && item.key in listed && item.at < last.at -> false
            // The question was answered; that the session had finished before only shows now.
            sameConnection && item.kind == PendingKind.DONE && PendingItem.key(item.session, PendingKind.ASK) in listed -> false
            else -> true
        }
    }

    /**
     * After the relay restarted, its first list lacks the machines that are not back yet. What it took out of the shade then
     * still waits. The same goes for a restart of the phone (see [AlertStore.shadeWasEmptied]).
     */
    private fun isBack(item: PendingItem) = item.key !in listed && seen[item.key]?.at == item.at

    private fun soundedRecently(item: PendingItem, now: Long): Boolean {
        val last = seen[item.key]?.soundedAt ?: return false
        return now - last in 0 until COOLDOWN.inWholeMilliseconds
    }
}

private val COOLDOWN = 30.seconds
private val MEMORY = 1.days
