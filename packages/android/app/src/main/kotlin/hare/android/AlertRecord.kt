package hare.android

import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds

/**
 * Android shows only so many notifications of an app and silently drops the rest: 25 on Android 10, 50 on later versions.
 * All servers share them, so each gets the same part and none can take that of another. Returns how many of its items get
 * a notification of their own; the summary names the others.
 *
 * Android counts a notification for a moment after it was taken away, and a changed one twice. So there is room for all
 * servers with their summaries, for one that replaces everything it has, and for four more: the service's, the test, the
 * summary Android itself makes of those two and the requests to sign in, and a summary that is just being changed.
 */
fun noticeRoom(servers: Int): Int = ((25 + 1 - 4) / (servers + 1) - 1).coerceAtLeast(0)

val MOST_URGENT_FIRST: Comparator<PendingItem> = compareBy<PendingItem> { it.kind }.thenByDescending { it.at }

/** An item to notify about. A quiet one appears without sound. One without a notification of its [own] is only in the summary. */
data class AlertPost(val item: PendingItem, val quiet: Boolean, val own: Boolean = true)

/** What makes the one sound for the new items of a list. */
data class Sound(
    val kind: PendingKind,
    /** The only item that can be heard. Null when the summary of the group sounds: for several, or for one that only the summary shows. */
    val alone: PendingItem?,
) {
    companion object {
        /** Null when nothing is to be heard. @param audible whether the phone's settings give this kind a sound or vibration */
        fun of(posts: List<AlertPost>, audible: (PendingKind) -> Boolean): Sound? {
            val loud = posts.filter { !it.quiet && audible(it.item.kind) }
            return if (loud.isEmpty()) null else Sound(loud.minOf { it.item.kind }, loud.singleOrNull()?.takeIf { it.own }?.item)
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
        /** There was no room for a notification of its own, so only the summary names it. It gets one when there is room. */
        val summarized: Boolean = false,
    ) {
        /** The user can see it in the shade, in one way or the other. */
        val shown: Boolean get() = posted || summarized
    }

    /** @param changed not the same items are [Seen.shown] as before */
    data class Outcome(val record: AlertRecord, val posts: List<AlertPost>, val changed: Boolean) {
        /** Something is to be shown, or the summary says something else than before. To take things away is not among it. */
        val shows: Boolean get() = (posts.isNotEmpty() || changed) && record.seen.values.any { it.shown }
    }

    /** @param showable wanted, and the phone lets it through */
    private class Candidate(val item: PendingItem, val news: Boolean, val wanted: Boolean, val showable: Boolean, val inShade: Boolean)

    /**
     * Compares the relay's list with this record.
     * @param sameConnection the last list came on this connection too
     * @param viewed the session on screen
     * @param room how many notifications the server may have, apart from the summary
     * @param blocked the kinds the phone's settings do not let through
     */
    fun next(items: List<PendingItem>, now: Long, sameConnection: Boolean, viewed: SessionRef?, room: Int, blocked: Set<PendingKind> = emptySet()): Outcome {
        val candidates = items.map { item ->
            val last = seen[item.key]
            val known = last != null && isKnown(item, last)
            val news = started && !known && !(sameConnection && wasBehindAQuestion(item))
            val onScreen = item.session == viewed
            val inShade = known && last.posted
            val wanted = if (news) !onScreen else known && last.wanted && (inShade || !onScreen)
            Candidate(item, news, wanted, showable = wanted && item.kind !in blocked, inShade)
        }
        val own = choose(candidates.filter { it.showable }.map { it.item }, room)
        val posts = mutableListOf<AlertPost>()
        val current = candidates.associate { candidate ->
            val item = candidate.item
            val last = seen[item.key]
            val posted = item.key in own
            val summarized = candidate.showable && !posted
            val post = if ((posted && !candidate.inShade) || (summarized && candidate.news)) {
                AlertPost(item, quiet = !candidate.news || soundedRecently(last, now), own = posted)
            } else {
                null
            }
            post?.let(posts::add)
            item.key to Seen(
                item.at,
                listedAt = now,
                soundedAt = if (post?.quiet == false) now else last?.soundedAt,
                wanted = candidate.wanted,
                posted = posted,
                summarized = summarized,
            )
        }
        // Kept for a while: a dev machine that was offline comes back with the same times.
        val gone = seen.filter { (key, last) -> key !in current && now - last.listedAt < MEMORY.inWholeMilliseconds }.mapValues { it.value.copy(posted = false, summarized = false) }
        val record = copy(heardAt = now, started = true, listed = current.keys, seen = gone + current)
        return Outcome(record, posts, changed = record.shownKeys != shownKeys)
    }

    private val shownKeys: Set<String> get() = seen.filterValues { it.shown }.keys

    /** The keys of those that get a notification of their own. */
    private fun choose(items: List<PendingItem>, room: Int): Set<String> = when {
        items.size <= room -> items
        // Android shows a group of one as that one alone. Nobody would see that there are more, so the summary stands for all.
        room == 1 -> emptyList()
        else -> items.sortedWith(MOST_URGENT_FIRST).take(room)
    }.mapTo(mutableSetOf()) { it.key }

    /** Nothing new: it has the time it had before, or an earlier one, because of two questions the later was answered first. */
    private fun isKnown(item: PendingItem, last: Seen) = last.at == item.at || (item.key in listed && item.at < last.at)

    /** The question was answered; that the session had finished before only shows now. */
    private fun wasBehindAQuestion(item: PendingItem) = item.kind == PendingKind.DONE && PendingItem.key(item.session, PendingKind.ASK) in listed

    /** [keys] are in the shade. The system took the others away: it does so on a restart, a forced stop, or when the user blocks them. */
    fun withShade(keys: Set<String>) = copy(seen = seen.mapValues { (key, last) -> last.copy(posted = last.posted && key in keys, summarized = false) })

    /** The user swiped this notification away, so it does not come back for what was waiting then. */
    fun dismissed(key: String) = dismissed { it == key }

    /** The user tapped the notification of [session]; a tap takes it away too. Null: the user tapped the summary or swiped it away. */
    fun opened(session: SessionRef?): AlertRecord {
        val keys = session?.let { PendingKind.entries.map { kind -> PendingItem.key(it, kind) } }
        return dismissed { keys == null || it in keys }
    }

    private fun dismissed(which: (String) -> Boolean) =
        copy(seen = seen.mapValues { (key, last) -> if (last.shown && which(key)) last.copy(wanted = false) else last })

    private fun soundedRecently(last: Seen?, now: Long): Boolean {
        val sounded = last?.soundedAt ?: return false
        return now - sounded in 0 until COOLDOWN.inWholeMilliseconds
    }
}

private val COOLDOWN = 30.seconds
private val MEMORY = 1.days
