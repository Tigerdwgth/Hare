package hare.android

import androidx.datastore.core.DataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** The servers on this phone, kept across restarts. */
class ServerStore(private val store: DataStore<ServerBook>) {
    val book: Flow<ServerBook> = store.data

    suspend fun current(): ServerBook = book.first()

    suspend fun opened(server: Server, origin: ServerOrigin) = store.updateData { it.opened(server, origin) }

    suspend fun identified(id: String, info: ServerInfo) = store.updateData { it.identified(id, info) }

    suspend fun keepApart(id: String, other: String) = store.updateData { it.keptApart(id, other) }

    /** Makes [other] part of [id]. [prepare] runs before anyone sees the joined record; the write may still fail after it. */
    suspend fun join(id: String, other: String, prepare: suspend () -> Unit) = store.updateData { book ->
        book.joined(id, other).also { if (it != book) prepare() }
    }

    suspend fun rename(id: String, label: String) = store.updateData { it.renamed(id, label) }

    suspend fun notify(id: String, on: Boolean) = store.updateData { it.notifying(id, on) }

    suspend fun remove(id: String) = store.updateData { it.without(id) }
}
