package hare.android

import android.app.Application
import androidx.datastore.dataStoreFile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.MainScope
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

class HareApp : Application() {
    /** Outlives the screens: a ticket on its way to the store is written even when its page is closed. */
    val scope: CoroutineScope = MainScope()

    val servers by lazy { ServerStore(jsonStore(dataStoreFile("servers.json"), ServerBook(), ServerBook.serializer())) }

    val tickets by lazy {
        TicketVault(jsonStore(dataStoreFile("tickets.json"), emptyMap(), MapSerializer(String.serializer(), String.serializer())), TicketVault::systemKey)
    }
}
