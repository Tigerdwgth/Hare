package hare.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.util.Base64
import java.util.UUID
import kotlin.time.Duration.Companion.days

/** What another app shared into Hare, as the page gets to know it (`share` in bridge-v1.json). */
@Serializable
data class Share(val id: String, val items: List<ShareItem>)

@Serializable
data class ShareItem(val kind: String, val name: String, val mime: String, val size: Long, val text: String? = null)

/** A piece of a shared file. */
@Serializable
data class ShareChunk(val base64: String, val done: Boolean)

/** A file another app offers. [size] is what that app says, if anything. */
class SharedFile(val name: String, val mime: String, val size: Long?, val open: () -> InputStream)

/** More than the app takes over in one go. */
class ShareTooLarge : IOException("too much to share at once")

/**
 * Holds shared text and files in [directory] until the page has taken them: other apps let this one read their files only
 * for a moment, and the user may first have to sign in and pick a session. Files are kept under numbers, never under the
 * names other apps gave them.
 */
class ShareInbox(private val directory: File) {

    suspend fun add(texts: List<String>, files: List<SharedFile>): Share = withContext(Dispatchers.IO) {
        val id = UUID.randomUUID().toString()
        val folder = File(directory, id)
        if (!folder.mkdirs()) throw IOException("cannot create a folder")
        try {
            val items = texts.map { ShareItem("text", TEXT_NAME, "text/plain", it.encodeToByteArray().size.toLong(), it) }.toMutableList()
            var room = MOST_IN_ONE_SHARE
            for (file in files) {
                val item = file.copyTo(File(folder, items.size.toString()))
                items += item
                if (item.size <= LARGEST_FILE) room -= item.size
                if (room < 0) throw ShareTooLarge()
            }
            // Written last: a share without it is not complete.
            Share(id, items).also { File(folder, CONTENTS).writeText(Json.encodeToString(it)) }
        } catch (error: Exception) {
            folder.deleteRecursively()
            throw error
        }
    }

    /** The page does not take files above its limit, so those are only named. */
    private fun SharedFile.copyTo(target: File): ShareItem {
        var length = size ?: 0
        if (length <= LARGEST_FILE) {
            length = open().use { input -> target.outputStream().use { input.copyAtMost(LARGEST_FILE + 1, it) } }
            if (length > LARGEST_FILE) target.delete()
        }
        return ShareItem("file", name, mime, length)
    }

    private fun InputStream.copyAtMost(limit: Long, output: OutputStream): Long {
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        var copied = 0L
        while (copied < limit) {
            val count = read(buffer, 0, minOf(buffer.size.toLong(), limit - copied).toInt())
            if (count < 0) break
            output.write(buffer, 0, count)
            copied += count
        }
        return copied
    }

    /** What the page has not finished yet, the oldest first. Leftovers of more than a day go. */
    suspend fun unfinished(): List<Share> = withContext(Dispatchers.IO) {
        val (old, recent) = directory.listFiles().orEmpty().partition { System.currentTimeMillis() - it.lastModified() > KEPT.inWholeMilliseconds }
        old.forEach(File::deleteRecursively)
        recent.sortedBy(File::lastModified).mapNotNull(::contents)
    }

    /** Null for a share that is still being copied, or whose files Android removed to make room. */
    private fun contents(folder: File): Share? = try {
        Json.decodeFromString<Share>(File(folder, CONTENTS).readText())
    } catch (incomplete: IOException) {
        null
    } catch (cutOff: SerializationException) {
        null
    }

    /** Up to a megabyte of file [index], from byte [offset] on. The page can only name shares that are here. */
    suspend fun read(id: String, index: Int, offset: Long): ShareChunk = withContext(Dispatchers.IO) {
        val folder = find(id) ?: throw IOException("no such share")
        val item = contents(folder)?.items?.getOrNull(index)
        require(item?.kind == "file" && offset >= 0) { "no such file" }
        RandomAccessFile(File(folder, index.toString()), "r").use { file ->
            val left = file.length() - offset
            require(left >= 0) { "beyond the end" }
            val bytes = ByteArray(minOf(left, CHUNK).toInt())
            file.seek(offset)
            file.readFully(bytes)
            ShareChunk(Base64.getEncoder().encodeToString(bytes), done = left == bytes.size.toLong())
        }
    }

    suspend fun finish(id: String) {
        withContext(Dispatchers.IO) { find(id)?.deleteRecursively() }
    }

    /** By comparing names: an id from the page is never part of a path. */
    private fun find(id: String): File? = directory.listFiles().orEmpty().find { it.name == id }

    companion object {
        /** What the page and the dev machine take: 20 MB. */
        const val LARGEST_FILE = 20L * 1024 * 1024
        private const val MOST_IN_ONE_SHARE = 200L * 1024 * 1024
        private const val CHUNK = 1L * 1024 * 1024
        private const val CONTENTS = "share.json"
        private const val TEXT_NAME = "text.txt"
        private val KEPT = 1.days
    }
}
