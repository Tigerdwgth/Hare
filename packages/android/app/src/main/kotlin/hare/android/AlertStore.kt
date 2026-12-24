package hare.android

import androidx.datastore.core.DataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException

/**
 * The [AlertRecord] of each server. What is in memory counts; the file is for the next process. When it cannot be written,
 * because the storage is full for example, notifications go on, and the next change tries to write everything again.
 */
class AlertStore(private val file: DataStore<Map<String, AlertRecord>>) {
    private val memory = MutableStateFlow<Map<String, AlertRecord>?>(null)
    private val turn = Mutex()

    /** The servers whose notifications the user has just dealt with; see [touched]. */
    val touches = MutableSharedFlow<String>()

    /** Starts once something has asked for a record. */
    val records: Flow<Map<String, AlertRecord>> = memory.filterNotNull()

    suspend fun read(server: String): AlertRecord? = turn.withLock { loaded()[server] }

    private suspend fun loaded(): Map<String, AlertRecord> = memory.value ?: try {
        file.data.first()
    } catch (unreadable: IOException) {
        emptyMap()
    }.also { memory.value = it }

    private suspend fun write(change: (Map<String, AlertRecord>) -> Map<String, AlertRecord>) = turn.withLock {
        loaded()
        val all = checkNotNull(memory.updateAndGet { change(it.orEmpty()) })
        try {
            file.updateData { all }
        } catch (notWritten: IOException) {
            // See above.
        }
    }

    /** [change] may run more than once. */
    suspend fun update(server: String, change: (AlertRecord?) -> AlertRecord) = write { it + (server to change(it[server])) }

    /** The connection is alive. Not worth a write every few minutes: after a restart of the app the first list says it again. */
    fun heard(server: String, now: Long) = memory.update { all -> all?.get(server)?.let { all + (server to it.copy(heardAt = now)) } ?: all }

    /** The user swiped or tapped notifications away; see [AlertRecord.dismissed] and [AlertRecord.opened]. */
    suspend fun touched(server: String, change: (AlertRecord) -> AlertRecord) {
        write { all -> all[server]?.let { all + (server to change(it)) } ?: all }
        touches.emit(server)
    }

    /** The record [from] becomes part of the record [to], and so does what is known about its notifications. */
    suspend fun move(from: String, to: String) = write { all -> all[from]?.takeIf { to !in all }?.let { all + (to to it) } ?: all }

    /** Forgets every server but these. */
    suspend fun keepOnly(servers: Set<String>) = write { all -> all.filterKeys { it in servers } }
}
