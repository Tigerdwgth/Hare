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
    private fun list(vararg items: PendingItem, after: Long = 60, sameConnection: Boolean = true, viewed: SessionRef? = null): List<String> {
        now += after * 1000
        val outcome = record.next(items.toList(), now, sameConnection, viewed)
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

    @Test
    fun aRestartOfThePhoneBringsBackWhatStillWaits() {
        list()
        list(permission(5))
        record = record.copy(listed = emptySet())
        assertEquals(listOf("~notes permission", "build ask"), list(permission(5), ask(6, build), sameConnection = false))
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
