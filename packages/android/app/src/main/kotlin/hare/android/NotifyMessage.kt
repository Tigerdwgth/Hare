package hare.android

import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject

/** Why a session needs its owner, the most urgent first. */
enum class PendingKind(val wire: String) {
    PERMISSION("permission"),
    ASK("ask"),
    DONE("done"),
}

/** One line of the relay's list. Its texts are ready to show, in the user's language. */
data class PendingItem(val session: SessionRef, val kind: PendingKind, val at: Long, val title: String, val body: String) {
    val key: String get() = key(session, kind)

    companion object {
        fun key(session: SessionRef, kind: PendingKind) = "${kind.wire} ${session.key}"
    }
}

/** What the relay sends on the notification connection (docs/notifications.md, section 7). */
sealed interface NotifyMessage {
    /** Everything that needs the user now: always the whole list. */
    data class Snapshot(val items: List<PendingItem>, val heartbeatMs: Long) : NotifyMessage

    data object Alive : NotifyMessage

    data class Test(val title: String, val body: String) : NotifyMessage

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        /** Null for a message this version does not know. */
        fun parse(text: String): NotifyMessage? = try {
            val message = json.parseToJsonElement(text).jsonObject
            when ((message["type"] as? JsonPrimitive)?.content) {
                "notify_snapshot" -> snapshot(message)
                "notify_alive" -> Alive
                "notify_test" -> json.decodeFromJsonElement<Texts>(message).let { Test(it.title, it.body) }
                else -> null
            }
        } catch (malformed: SerializationException) {
            null
        } catch (notAnObject: IllegalArgumentException) {
            null
        }

        private fun snapshot(message: JsonObject): Snapshot {
            val list = json.decodeFromJsonElement<Items>(message)
            val kinds = PendingKind.entries.associateBy { it.wire }
            return Snapshot(
                // A newer relay may have reasons this version has no channel for.
                list.items.mapNotNull { item -> kinds[item.kind]?.let { PendingItem(SessionRef(item.machineId, item.sessionId), it, item.at, item.title, item.body) } },
                list.heartbeatMs,
            )
        }
    }

    @Serializable
    private class Items(val heartbeatMs: Long, val items: List<Item>)

    @Serializable
    private class Item(val machineId: String, val sessionId: String, val kind: String, val at: Long, val title: String, val body: String)

    @Serializable
    private class Texts(val title: String, val body: String)
}
