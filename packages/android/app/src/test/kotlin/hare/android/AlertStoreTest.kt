package hare.android

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** With a real file. */
class AlertStoreTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val file by lazy { File(folder.root, "alerts/alerts.json") }
    private val session = SessionRef("workbox", "notes")
    private val key = PendingItem.key(session, PendingKind.ASK)
    private val record = AlertRecord("alice", heardAt = 1, started = true, listed = setOf(key), seen = mapOf(key to AlertRecord.Seen(5, listedAt = 1, wanted = true, posted = true)))

    private fun store() = AlertStore(jsonStore(file, emptyMap(), MapSerializer(String.serializer(), AlertRecord.serializer())))

    @Test
    fun aFileThatCannotBeWrittenDoesNotStopNotifications() = runBlocking {
        // Where its folder should be is a file, so nobody can write there, whoever runs the test.
        val inTheWay = checkNotNull(file.parentFile).apply { writeText("") }
        val alerts = store()
        alerts.update("a") { record }
        assertEquals("what was announced is still known", record, alerts.read("a"))
        alerts.keepOnly(setOf("a"))
        inTheWay.delete()
        alerts.heard("a", 7)
        alerts.update("b") { record }
        assertTrue("the next change writes everything", file.readText().let { "\"a\"" in it && "\"b\"" in it && "\"heardAt\":7" in it })
    }

    @Test
    fun aSignOfLifeIsNotWritten() = runBlocking {
        val alerts = store()
        alerts.heard("a", 7)
        assertNull(alerts.read("a"))
        alerts.update("a") { record }
        val written = file.readText()
        alerts.heard("a", 7)
        assertEquals(7L, alerts.records.first()["a"]?.heardAt)
        assertEquals(written, file.readText())
    }

    @Test
    fun aRecordThatBecomesPartOfAnotherTakesItsMemoryAlong() = runBlocking {
        val alerts = store()
        alerts.update("a") { record }
        alerts.move("a", "b")
        alerts.keepOnly(setOf("b"))
        assertNull(alerts.read("a"))
        // The notifications of the old record are gone from the shade.
        val item = PendingItem(session, PendingKind.ASK, 5, "title", "body")
        val news = PendingItem(session, PendingKind.PERMISSION, 6, "title", "body")
        val outcome = checkNotNull(alerts.read("b")).withShade(emptySet()).next(listOf(item, news), now = 100_000, sameConnection = false, viewed = null, room = 10)
        assertEquals(listOf(AlertPost(item, quiet = true), AlertPost(news, quiet = false)), outcome.posts)

        alerts.update("c") { record.copy(heardAt = 9) }
        alerts.move("b", "c")
        assertEquals("one that is connected itself knows better", 9L, alerts.read("c")?.heardAt)
    }
}
