package hare.android

import android.content.Context
import androidx.datastore.core.CorruptionException
import androidx.datastore.core.DataStore
import androidx.datastore.core.Serializer
import androidx.datastore.dataStore
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.InputStream
import java.io.OutputStream

/** The relay address used last, filled in the next time the app opens. */
@Serializable
data class SavedAddress(val origin: String = "")

private object SavedAddressSerializer : Serializer<SavedAddress> {
    override val defaultValue = SavedAddress()

    override suspend fun readFrom(input: InputStream): SavedAddress = try {
        Json.decodeFromString(input.readBytes().decodeToString())
    } catch (error: SerializationException) {
        throw CorruptionException("saved address", error)
    }

    override suspend fun writeTo(t: SavedAddress, output: OutputStream) {
        output.write(Json.encodeToString(t).encodeToByteArray())
    }
}

val Context.savedAddress: DataStore<SavedAddress> by dataStore("saved-address.json", SavedAddressSerializer)
