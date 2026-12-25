package hare.android

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.Base64
import kotlin.random.Random

class ShareInboxTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val directory by lazy { File(folder.root, "shared") }
    private val inbox by lazy { ShareInbox(directory) }

    private fun file(name: String, bytes: ByteArray, size: Long? = null) = SharedFile(name, "image/png", size) { bytes.inputStream() }

    /** Zeros without end, for files too large to keep in memory. */
    private fun zeros(length: Long) = object : InputStream() {
        private var left = length
        override fun read(): Int = if (left-- > 0) 0 else -1
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (left <= 0) return -1
            return minOf(left, len.toLong()).toInt().also { left -= it }
        }
    }

    private suspend fun readAll(share: Share, index: Int): ByteArray {
        val all = ByteArrayOutputStream()
        do {
            val chunk = inbox.read(share.id, index, all.size().toLong())
            all.write(Base64.getDecoder().decode(chunk.base64))
        } while (!chunk.done)
        return all.toByteArray()
    }

    @Test
    fun aSharedFileComesOutInPiecesByteForByte() = runBlocking {
        for (length in listOf(0, 1, 1024 * 1024, 2 * 1024 * 1024 + 5)) {
            val bytes = Random(length).nextBytes(length)
            val share = inbox.add(listOf("hello 你好"), listOf(file("../../photo.png", bytes)))
            assertEquals(ShareItem("text", "text.txt", "text/plain", 12, "hello 你好"), share.items[0])
            assertEquals(ShareItem("file", "../../photo.png", "image/png", length.toLong()), share.items[1])
            assertArrayEquals(bytes, readAll(share, 1))
        }
        assertEquals("names from outside are not used for files", emptyList<File>(), folder.root.walk().filter { "photo" in it.name }.toList())
    }

    @Test
    fun aShareWaitsUntilThePageIsDoneWithIt() = runBlocking {
        val share = inbox.add(listOf("hello"), listOf(file("a.png", byteArrayOf(1))))
        assertEquals("also after a restart", listOf(share), ShareInbox(directory).unfinished())
        inbox.finish("..")
        inbox.finish("another")
        assertEquals(listOf(share), inbox.unfinished())
        inbox.finish(share.id)
        assertEquals(emptyList<Share>(), inbox.unfinished())
        assertEquals(emptyList<String>(), directory.list().orEmpty().toList())
    }

    @Test
    fun leftoversGoAfterADay() = runBlocking {
        val old = inbox.add(listOf("old"), emptyList())
        val new = inbox.add(listOf("new"), emptyList())
        val copying = File(directory, "copying").apply { mkdir() }
        assertTrue(File(directory, old.id).setLastModified(System.currentTimeMillis() - 25 * 3_600_000L))
        assertEquals(listOf(new), inbox.unfinished())
        assertFalse(File(directory, old.id).exists())
        assertTrue("one that is still being copied stays", copying.exists())
    }

    @Test
    fun aFileAboveTheLimitIsOnlyNamed() = runBlocking {
        val limit = ShareInbox.LARGEST_FILE
        val share = inbox.add(
            emptyList(),
            listOf(
                SharedFile("said", "video/mp4", limit + 1) { throw IOException("not opened") },
                SharedFile("unsaid", "video/mp4", null) { zeros(Long.MAX_VALUE) },
                SharedFile("fits", "video/mp4", null) { zeros(limit) },
            ),
        )
        assertEquals(listOf(limit + 1, limit + 1, limit), share.items.map { it.size })
        assertEquals(setOf("share.json", "2"), File(directory, share.id).list().orEmpty().toSet())
        assertThrows(IOException::class.java) { runBlocking { inbox.read(share.id, 0, 0) } }
        Unit
    }

    @Test
    fun aShareThatFailsLeavesNothing() = runBlocking {
        val largest = { SharedFile("a", "video/mp4", null) { zeros(ShareInbox.LARGEST_FILE) } }
        assertThrows(ShareTooLarge::class.java) { runBlocking { inbox.add(emptyList(), List(11) { largest() }) } }
        assertThrows(IOException::class.java) { runBlocking { inbox.add(listOf("x"), listOf(SharedFile("a", "image/png", 3) { throw IOException("gone") })) } }
        assertEquals(emptyList<String>(), directory.list().orEmpty().toList())
    }

    @Test
    fun thePageGetsNothingElse() = runBlocking {
        val share = inbox.add(listOf("hello"), listOf(file("a.png", byteArrayOf(1, 2))))
        File(folder.root, "0").writeText("private")
        for (id in listOf("..", ".", "", "../shared/${share.id}", "another")) {
            assertThrows(id, IOException::class.java) { runBlocking { inbox.read(id, 0, 0) } }
        }
        for ((index, offset) in listOf(0 to 0L, 2 to 0L, -1 to 0L, 1 to -1L, 1 to 3L)) {
            assertThrows("$index $offset", IllegalArgumentException::class.java) { runBlocking { inbox.read(share.id, index, offset) } }
        }
        assertEquals(ShareChunk("", done = true), inbox.read(share.id, 1, 2))
    }
}
