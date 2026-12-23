package hare.android

import androidx.datastore.core.DataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** The servers on this phone, kept across restarts. */
class ServerStore(private val store: DataStore<ServerBook>) {
    val book: Flow<ServerBook> = store.data

    suspend fun current(): ServerBook = book.first()

    suspend fun opened(server: Server, origin: ServerOrigin) = store.updateData { it.opened(server, origin) }

    /** @return the ids of the records that became part of [id] */
    suspend fun identified(id: String, info: ServerInfo): Set<String> {
        var before = emptySet<String>()
        val after = store.updateData { book ->
            before = book.ids()
            book.identified(id, info)
        }
        return before - after.ids()
    }

    suspend fun rename(id: String, label: String) = store.updateData { it.renamed(id, label) }

    suspend fun remove(id: String) = store.updateData { it.without(id) }

    private fun ServerBook.ids() = servers.mapTo(mutableSetOf()) { it.id }
}
