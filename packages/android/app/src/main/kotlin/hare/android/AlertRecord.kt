package hare.android

import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds

/** An item to notify about. A quiet one appears without sound. */
data class AlertPost(val item: PendingItem, val quiet: Boolean)

/** What makes the one sound for the new items of a list. */
data class Sound(
    val kind: PendingKind,
    /** The only item that can be heard. Several leave it to the summary of their group: null then. */
    val alone: PendingItem?,
) {
    companion object {
        /** Null when nothing is to be heard. @param audible whether the phone's settings give this kind a sound or vibration */
        fun of(posts: List<AlertPost>, audible: (PendingKind) -> Boolean): Sound? {
            val loud = posts.filter { !it.quiet && audible(it.item.kind) }.map { it.item }
            return if (loud.isEmpty()) null else Sound(loud.minOf { it.kind }, loud.singleOrNull())
        }
    }
}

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
        /** It belongs in the shade as long as it waits: it was news, and the user has not dealt with its notification. */
        val wanted: Boolean = false,
        /** It is in the shade. A wanted one may be missing because of the phone's settings or a restart; then it comes back. */
        val posted: Boolean = false,
    )

    data class Outcome(val record: AlertRecord, val posts: List<AlertPost>)

    /**
     * Compares the relay's list with this record.
     * @param sameConnection the last list came on this connection too
     * @param viewed the session on screen
     * @param blocked the kinds the phone's settings do not let through
     */
    fun next(items: List<PendingItem>, now: Long, sameConnection: Boolean, viewed: SessionRef?, blocked: Set<PendingKind> = emptySet()): Outcome {
        val posts = mutableListOf<AlertPost>()
        val current = items.associate { item ->
            val last = seen[item.key]
            val known = last != null && isKnown(item, last)
            val news = started && !known && !(sameConnection && wasBehindAQuestion(item))
            val onScreen = item.session == viewed
            val inShade = known && last.posted
            val wanted = if (news) !onScreen else known && last.wanted && (inShade || !onScreen)
            val post = if (wanted && !inShade && item.kind !in blocked) AlertPost(item, quiet = !news || soundedRecently(last, now)) else null
            post?.let(posts::add)
            item.key to Seen(
                item.at,
                listedAt = now,
                soundedAt = if (post?.quiet == false) now else last?.soundedAt,
                wanted = wanted,
                posted = wanted && item.kind !in blocked,
            )
        }
        // Kept for a while: a dev machine that was offline comes back with the same times.
        val gone = seen.filter { (key, last) -> key !in current && now - last.listedAt < MEMORY.inWholeMilliseconds }.mapValues { it.value.copy(posted = false) }
        return Outcome(copy(heardAt = now, started = true, listed = current.keys, seen = gone + current), posts)
    }

    /** Nothing new: it has the time it had before, or an earlier one, because of two questions the later was answered first. */
    private fun isKnown(item: PendingItem, last: Seen) = last.at == item.at || (item.key in listed && item.at < last.at)

    /** The question was answered; that the session had finished before only shows now. */
    private fun wasBehindAQuestion(item: PendingItem) = item.kind == PendingKind.DONE && PendingItem.key(item.session, PendingKind.ASK) in listed

    /** [keys] are in the shade. The system took the others away: it does so on a restart, a forced stop, or when the user blocks them. */
    fun withShade(keys: Set<String>) = copy(seen = seen.mapValues { (key, last) -> if (key in keys) last else last.copy(posted = false) })

    /** The user swiped this notification away, so it does not come back for what was waiting then. */
    fun dismissed(key: String) = dismissed { it == key }

    /** The user tapped the notification of [session], or the summary of all of them when that is null. A tap takes it away too. */
    fun opened(session: SessionRef?): AlertRecord {
        val keys = session?.let { PendingKind.entries.map { kind -> PendingItem.key(it, kind) } }
        return dismissed { keys == null || it in keys }
    }

    private fun dismissed(which: (String) -> Boolean) =
        copy(seen = seen.mapValues { (key, last) -> if (last.posted && which(key)) last.copy(wanted = false) else last })

    private fun soundedRecently(last: Seen?, now: Long): Boolean {
        val sounded = last?.soundedAt ?: return false
        return now - sounded in 0 until COOLDOWN.inWholeMilliseconds
    }
}

private val COOLDOWN = 30.seconds
private val MEMORY = 1.days
