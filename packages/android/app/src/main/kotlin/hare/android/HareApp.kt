package hare.android

import android.app.Application
import android.widget.Toast
import androidx.datastore.dataStoreFile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import java.io.File
import java.io.IOException

class HareApp : Application() {
    /** Outlives the screens: a ticket on its way to the store is written even when its page is closed. */
    val scope: CoroutineScope = MainScope()

    val servers by lazy { ServerStore(jsonStore(dataStoreFile("servers.json"), ServerBook(), ServerBook.serializer())) }

    val tickets by lazy {
        TicketVault(jsonStore(dataStoreFile("tickets.json"), emptyMap(), MapSerializer(String.serializer(), String.serializer())), TicketVault::systemKey)
    }

    val alerts by lazy { AlertStore(jsonStore(dataStoreFile("alerts.json"), emptyMap(), MapSerializer(String.serializer(), AlertRecord.serializer()))) }

    val shares by lazy { ShareInbox(File(cacheDir, "shared")) }

    val relay by lazy { RelayClient() }

    val notices by lazy { Notices(this) }

    /** The notification connections, by server; empty while the service does not run. */
    val links = MutableStateFlow<Map<String, Link>>(emptyMap())

    /** The kinds of notifications the phone does not let through, as far as the app has noticed. */
    val blocked = MutableStateFlow<Set<PendingKind>>(emptySet())

    fun noticeBlocked() {
        blocked.value = notices.blocked()
    }

    /** Stores what the user asked for. Returns false after telling the user that it cannot be written: the storage may be full. */
    suspend fun store(change: suspend () -> Unit): Boolean = try {
        change()
        true
    } catch (notWritten: IOException) {
        Toast.makeText(this, R.string.not_stored, Toast.LENGTH_LONG).show()
        false
    }

    /** Forgets the tickets no server has any more. */
    suspend fun forgetStrayTickets() = try {
        tickets.keepOnly { servers.current().servers.mapTo(mutableSetOf()) { it.id } }
    } catch (notWritten: IOException) {
        // The next start of the app tries again.
    }

    /** The session whose terminal the user looks at; null while the app or the page is out of sight. For the main thread. */
    var viewing: Viewing? = null
}

/** A session on screen, and the record of its server. */
data class Viewing(val server: String, val session: SessionRef)
