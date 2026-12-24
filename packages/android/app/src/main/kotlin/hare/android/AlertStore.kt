package hare.android

import androidx.datastore.core.DataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** The [AlertRecord] of each server, kept across restarts. */
class AlertStore(private val store: DataStore<Map<String, AlertRecord>>) {
    val records: Flow<Map<String, AlertRecord>> = store.data

    suspend fun read(server: String): AlertRecord? = store.data.first()[server]

    suspend fun save(server: String, record: AlertRecord) = store.updateData { it + (server to record) }

    /**
     * The phone was restarted or the app updated, and the notifications are gone. With empty last lists, what still waits
     * comes back without sound.
     */
    suspend fun shadeWasEmptied() = store.updateData { records -> records.mapValues { (_, record) -> record.copy(listed = emptySet()) } }

    /** Forgets every server but these. */
    suspend fun keepOnly(servers: Set<String>) = store.updateData { records -> records.filterKeys { it in servers } }
}
