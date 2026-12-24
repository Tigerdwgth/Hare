package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The messages of docs/notifications.md, section 7.2. */
class NotifyMessageTest {
    @Test
    fun theListIsReadWithoutWhatThisVersionDoesNotKnow() {
        val message = NotifyMessage.parse(
            """{"type":"notify_snapshot","heartbeatMs":240000,"later":1,"items":[
            {"machineId":"workbox","sessionId":"docs","kind":"ask","at":1798012805000,"title":"docs 等你回答","body":"workbox · 点开回答","color":"red"},
            {"machineId":"workbox","sessionId":"old","kind":"overdue","at":1798012805000,"title":"x","body":"y"}]}""",
        )
        assertEquals(
            NotifyMessage.Snapshot(listOf(PendingItem(SessionRef("workbox", "docs"), PendingKind.ASK, 1798012805000, "docs 等你回答", "workbox · 点开回答")), 240_000),
            message,
        )
        assertEquals(NotifyMessage.Snapshot(emptyList(), 1000), NotifyMessage.parse("""{"type":"notify_snapshot","heartbeatMs":1000,"items":[]}"""))
    }

    @Test
    fun theOtherMessages() {
        assertEquals(NotifyMessage.Alive, NotifyMessage.parse("""{"type":"notify_alive"}"""))
        assertEquals(NotifyMessage.Test("Test", "It works"), NotifyMessage.parse("""{"type":"notify_test","title":"Test","body":"It works"}"""))
        listOf("", "[]", "7", "{}", """{"type":"news"}""", """{"type":{}}""", """{"type":"notify_test"}""", """{"type":"notify_snapshot","heartbeatMs":1}""")
            .forEach { assertNull(it, NotifyMessage.parse(it)) }
    }
}
