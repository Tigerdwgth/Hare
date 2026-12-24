package hare.android

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

/** The rules of docs/notifications.md, section 7.2, one list after the other. */
class AlertRecordTest {
    private val notes = SessionRef("workbox", "notes")
    private val build = SessionRef("laptop-a", "build")
    private var record = AlertRecord("alice", heardAt = 0)
    private var now = 1_000_000L

    private fun permission(at: Long, session: SessionRef = notes) = PendingItem(session, PendingKind.PERMISSION, at, "title", "body")
    private fun ask(at: Long, session: SessionRef = notes) = PendingItem(session, PendingKind.ASK, at, "title", "body")
    private fun done(at: Long, session: SessionRef = notes) = PendingItem(session, PendingKind.DONE, at, "title", "body")

    /** The next list, a minute later unless said otherwise. Returns what is shown, with a `~` in front of quiet ones. */
    private fun list(vararg items: PendingItem, after: Long = 60, sameConnection: Boolean = true, viewed: SessionRef? = null, blocked: Set<PendingKind> = emptySet()): List<String> {
        now += after * 1000
        val outcome = record.next(items.toList(), now, sameConnection, viewed, blocked)
        record = outcome.record
        return outcome.posts.map { (if (it.quiet) "~" else "") + it.item.session.sessionId + " " + it.item.kind.wire }
    }

    private val none = emptyList<String>()

    @Test
    fun theFirstListIsOldNews() {
        assertEquals(none, list(done(1), permission(2, build), sameConnection = false))
        assertEquals(none, list(done(1), permission(2, build)))
        assertEquals(listOf("notes permission"), list(permission(3), permission(2, build)))
    }

    @Test
    fun aNewItemIsShownOnce() {
        list()
        assertEquals(listOf("notes permission"), list(permission(5)))
        assertEquals(none, list(permission(5)))
        assertEquals("a new connection, a restart", none, list(permission(5), sameConnection = false))
        record = Json.decodeFromString(Json.encodeToString(record))
        assertEquals(none, list(permission(5), sameConnection = false))
        assertEquals("another one of the same kind", listOf("notes permission"), list(permission(6)))
    }

    @Test
    fun anEarlierTimeIsNewsOnlyWhenTheItemWasGone() {
        list()
        list(ask(20))
        assertEquals("the later of two questions was answered", none, list(ask(10)))
        assertEquals(none, list(ask(10)))
        list()
        assertEquals("asked again, by a clock that is behind", listOf("notes ask"), list(ask(9)))
    }

    @Test
    fun aMachineThatWasAwayBringsItsItemsBackWithoutSound() {
        list()
        list(permission(5))
        assertEquals(none, list())
        assertEquals(listOf("~notes permission"), list(permission(5), after = 23 * 3600))
        assertEquals(none, list(permission(5)))
        list(after = 60)
        list(after = 25 * 3600)
        assertEquals("forgotten after a day", listOf("notes permission"), list(permission(5)))
    }

    /** After a restart of the phone, an update or a forced stop. */
    private fun emptyShade() { record = record.withShade(emptySet()) }

    @Test
    fun whatTheSystemTookAwayComesBackWithoutSound() {
        list()
        list(permission(5))
        emptyShade()
        assertEquals(listOf("~notes permission", "build ask"), list(permission(5), ask(6, build), sameConnection = false))
        record = record.withShade(setOf(permission(5).key))
        assertEquals("only what is missing", listOf("~build ask"), list(permission(5), ask(6, build), sameConnection = false))
    }

    /** The relay's first list after its restart lacks the machines that are not back yet. */
    private fun assertStaysHidden(vararg items: PendingItem) {
        assertEquals("the relay restarted", none, list(sameConnection = false))
        assertEquals(none, list(*items, after = 5))
        emptyShade()
        assertEquals("the phone restarted", none, list(*items, sameConnection = false))
    }

    @Test
    fun whatWasNeverShownDoesNotAppearAfterARestart() {
        list(done(1), permission(2, build), sameConnection = false)
        assertStaysHidden(done(1), permission(2, build))

        list(permission(5), viewed = notes)
        assertStaysHidden(permission(5))

        list(ask(20))
        assertEquals(none, list(done(8)))
        assertStaysHidden(done(8))
    }

    @Test
    fun whatTheUserSwipedAwayStaysAway() {
        list()
        list(permission(5), permission(5, build))
        record = record.dismissed(permission(5).key)
        assertEquals(none, list(permission(5), permission(5, build)))
        list(sameConnection = false)
        assertEquals(listOf("~build permission"), list(permission(5), permission(5, build), after = 5))
        assertEquals("the next one counts", listOf("notes permission"), list(permission(6), permission(5, build)))
    }

    @Test
    fun whatTheUserTappedStaysAway() {
        val blocked = setOf(PendingKind.ASK)
        list()
        list(permission(5), permission(5, build), ask(5, SessionRef("workbox", "docs")), blocked = blocked)
        val before = record
        record = before.opened(notes)
        emptyShade()
        assertEquals(listOf("~build permission"), list(permission(5), permission(5, build), sameConnection = false))
        record = before.opened(null)
        emptyShade()
        assertEquals(
            "the summary stands for all that were there", listOf("~docs ask"),
            list(permission(5), permission(5, build), ask(5, SessionRef("workbox", "docs")), sameConnection = false),
        )
    }

    @Test
    fun aSessionTheUserIsLookingAtIsNotBroughtBack() {
        list()
        list(permission(5))
        emptyShade()
        assertEquals(none, list(permission(5), sameConnection = false, viewed = notes))
        assertEquals(none, list(permission(5)))
    }

    @Test
    fun whatCameWhileTheUserBlockedItAppearsWithoutSoundAfterwards() {
        val all = PendingKind.entries.toSet()
        list()
        list(permission(5))
        assertEquals(none, list(permission(5), ask(6, build), blocked = all))
        assertEquals(none, list(permission(5), ask(6, build), blocked = all))
        assertEquals("it made no sound", null, record.seen[ask(6, build).key]?.soundedAt)
        assertEquals("allowed again", listOf("~notes permission", "~build ask"), list(permission(5), ask(6, build)))
        assertEquals(none, list(permission(5), ask(6, build)))
        assertEquals("only one kind is blocked", listOf("notes ask"), list(ask(7), permission(8, build), blocked = setOf(PendingKind.PERMISSION)))
        assertEquals("a question behind which it had finished before", none, list(done(3), permission(8, build), blocked = setOf(PendingKind.PERMISSION)))
    }

    private fun sound(vararg posts: AlertPost, silent: Set<PendingKind> = emptySet()) = Sound.of(posts.toList()) { it !in silent }

    @Test
    fun severalNewItemsMakeOneSoundThatIsOneOfTheirs() {
        val loud = { item: PendingItem -> AlertPost(item, quiet = false) }
        val quiet = { item: PendingItem -> AlertPost(item, quiet = true) }
        assertEquals(null, sound())
        assertEquals(null, sound(quiet(permission(1))))
        assertEquals("one alone sounds itself", Sound(PendingKind.DONE, done(2, build)), sound(quiet(permission(1)), loud(done(2, build))))
        assertEquals("the most urgent of the new ones", Sound(PendingKind.ASK, null), sound(quiet(permission(1)), loud(done(2, build)), loud(ask(2))))
        val silent = setOf(PendingKind.PERMISSION)
        assertEquals("the only one that can be heard", Sound(PendingKind.ASK, ask(2, build)), sound(loud(permission(1)), loud(ask(2, build)), silent = silent))
        assertEquals(null, sound(loud(permission(1)), loud(permission(1, build)), silent = silent))
    }

    @Test
    fun finishedShowsThroughAnAnsweredQuestionWithoutANotice() {
        list()
        list(ask(20))
        assertEquals(none, list(done(8)))
        assertEquals("and stays quiet", none, list(done(8), sameConnection = false))
        assertEquals("the next time it finishes counts", listOf("notes done"), list(done(30)))

        list(ask(40))
        assertEquals("on a new connection nobody knows what happened between", listOf("notes done"), list(done(35), sameConnection = false))
    }

    @Test
    fun withinHalfAMinuteTheSameKindMakesNoSecondSound() {
        list()
        assertEquals(listOf("notes permission"), list(permission(5)))
        assertEquals(listOf("~notes permission"), list(permission(6), after = 10))
        assertEquals("another kind and another session do", listOf("notes ask", "build permission"), list(ask(7), permission(7, build), after = 5))
        assertEquals("a quiet one does not start the time again", listOf("notes permission"), list(permission(8), after = 16))
        assertEquals(listOf("~notes permission"), list(permission(9), after = 29))
    }

    @Test
    fun aClockSetBackDoesNotSilenceForLong() {
        list()
        list(permission(5))
        assertEquals(listOf("notes permission"), list(permission(6), after = -7200))
    }

    @Test
    fun theSessionOnScreenIsNotShownAndNotLaterEither() {
        list()
        assertEquals(listOf("build ask"), list(permission(5), ask(5, build), viewed = notes))
        assertEquals(none, list(permission(5), ask(5, build), after = 5))
        assertEquals("it made no sound, so the next one does", listOf("notes permission"), list(permission(6), ask(5, build), after = 5))
    }
}
