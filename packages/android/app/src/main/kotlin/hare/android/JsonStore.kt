package hare.android

import androidx.datastore.core.CorruptionException
import androidx.datastore.core.DataStore
import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.Serializer
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import java.io.File
import java.io.InputStream
import java.io.OutputStream

private val json = Json { ignoreUnknownKeys = true }

private class JsonSerializer<T>(override val defaultValue: T, private val serializer: KSerializer<T>) : Serializer<T> {
    override suspend fun readFrom(input: InputStream): T = try {
        json.decodeFromString(serializer, input.readBytes().decodeToString())
    } catch (error: IllegalArgumentException) {
        // SerializationException is one; a map cut off after a key throws the plain one.
        throw CorruptionException("not readable", error)
    }

    override suspend fun writeTo(t: T, output: OutputStream) = output.write(json.encodeToString(serializer, t).encodeToByteArray())
}

/** A DataStore over one JSON file. An unreadable file counts as empty: the app must still start. */
fun <T> jsonStore(file: File, empty: T, serializer: KSerializer<T>): DataStore<T> = DataStoreFactory.create(
    serializer = JsonSerializer(empty, serializer),
    corruptionHandler = ReplaceFileCorruptionHandler { empty },
    produceFile = { file },
)
