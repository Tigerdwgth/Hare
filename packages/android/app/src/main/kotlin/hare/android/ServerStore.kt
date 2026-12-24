package hare.android

import androidx.datastore.core.DataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** The servers on this phone, kept across restarts. */
class ServerStore(private val store: DataStore<ServerBook>) {
    val book: Flow<ServerBook> = store.data

    suspend fun current(): ServerBook = book.first()

    suspend fun opened(server: Server, origin: ServerOrigin) = store.updateData { it.opened(server, origin) }

    /** [forget] gets the ids of the records that become part of [id], while they still exist: a ticket must not outlive its record. */
    suspend fun identified(id: String, info: ServerInfo, forget: suspend (Set<String>) -> Unit) = store.updateData { book ->
        book.identified(id, info).also { forget(book.ids() - it.ids()) }
    }

    suspend fun rename(id: String, label: String) = store.updateData { it.renamed(id, label) }

    suspend fun notify(id: String, on: Boolean) = store.updateData { it.notifying(id, on) }

    suspend fun remove(id: String) = store.updateData { it.without(id) }

    private fun ServerBook.ids() = servers.mapTo(mutableSetOf()) { it.id }
}
