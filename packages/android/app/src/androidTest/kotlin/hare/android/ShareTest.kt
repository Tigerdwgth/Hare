package hare.android

import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Parcel
import android.provider.MediaStore
import androidx.core.content.FileProvider
import androidx.core.net.toUri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import kotlin.random.Random

/** Text and pictures from other apps, on their way into a terminal. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 33)
class ShareTest {
    private val relay = LiveRelay.fromArguments()
    private val resolver = app.contentResolver
    private val pictures = mutableListOf<Uri>()

    @Serializable
    private data class Upload(val name: String, val size: Int, val sha256: String)

    @After
    fun deletePictures() = pictures.forEach { resolver.delete(it, null, null) }

    /** Noise, so that the file is large enough to travel in several pieces. */
    private fun picture(seed: Int): ByteArray {
        val (width, height) = 1000 to 700
        val noise = Random(seed)
        val pixels = IntArray(width * height) { noise.nextInt() or (0xFF shl 24) }
        val file = ByteArrayOutputStream()
        Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, file)
        return file.toByteArray()
    }

    /** Puts a picture into the phone's gallery, whose addresses are what the gallery app shares. */
    private fun inGallery(name: String, bytes: ByteArray): Uri {
        val row = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
        }
        val uri = checkNotNull(resolver.insert(MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), row))
        pictures += uri
        checkNotNull(resolver.openOutputStream(uri)).use { it.write(bytes) }
        return uri
    }

    private fun share(intent: Intent) = instrumentation.targetContext.startActivity(intent.setPackage(app.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))

    private fun shareText(text: String) = share(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text))

    private fun LivePage.choose(session: String) {
        tap("[...document.querySelectorAll('[data-share-session]')].find(b => b.textContent.includes(${JsonPrimitive(session)}))")
        waitForTerminal()
    }

    private fun unfinished() = runBlocking { app.shares.unfinished() }

    private fun assertArrived(name: String, bytes: ByteArray) {
        val uploads = Json.decodeFromString<List<Upload>>(relay.control("/uploads")).filter { it.name.endsWith(name) }
        val sha256 = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        assertEquals(listOf(bytes.size to sha256), uploads.map { it.size to it.sha256 })
    }

    @Test
    fun aPictureArrivesByteForByteAndNothingIsSent() = LivePage.open(relay) { live ->
        val bytes = picture(1)
        assertTrue("several pieces: ${bytes.size}", bytes.size > 2 * 1024 * 1024)
        val name = "hare-shared-${Random.nextBits(28).toString(16)}"
        live.signIn(relay)
        share(Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, inGallery("$name.png", bytes)))
        live.waitForPage("the list of sessions to share with", "document.querySelector('[data-share-session]')")
        Thread.sleep(1000)   // the sheet slides in
        screenshot("share")
        live.choose(relay.sessionId)
        live.waitForCard(name)
        assertArrived("$name.png", bytes)
        waitFor("the app's copy to be deleted") { unfinished().isEmpty() }
        Thread.sleep(2000)
        assertFalse("nothing is sent until the user says so", live.output().contains(name))
        live.tap(LivePage.SEND)
        live.waitForOutput(name)
    }

    @Test
    fun severalPicturesArrive() = LivePage.open(relay) { live ->
        val files = mapOf("hare-one.png" to picture(2), "hare-two.png" to picture(3))
        live.signIn(relay)
        val addresses = ArrayList(files.map { (name, bytes) -> inGallery(name, bytes) })
        share(Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*").putParcelableArrayListExtra(Intent.EXTRA_STREAM, addresses))
        live.choose(relay.sessionId)
        files.forEach { (name, bytes) ->
            live.waitForCard(name.removeSuffix(".png"))
            assertArrived(name, bytes)
        }
    }

    @Test
    fun sharedTextWaitsInTheInputBox() = LivePage.open(relay) { live ->
        live.signIn(relay)
        // not "shared-5": the pictures the other tests have shared are named hare-shared-<random>, and the terminal still shows them
        shareText("echo came-$((2+3))-once")
        live.choose(relay.sessionId)
        live.waitForPage("the text in the box", "${LivePage.COMPOSER}.value.includes('echo came-$((2+3))-once')")
        Thread.sleep(2000)
        assertFalse("nothing was sent", live.evaluate("document.body.innerText").contains("came-5-once"))
        live.tap(LivePage.SEND)
        live.waitForOutput("came-5-once")
    }

    /** The app is not signed in when something is shared, and the page goes away before the user has picked a session. */
    @Test
    fun anUnfinishedShareComesBackAfterEveryLoad() = LivePage.open(relay) { live ->
        shareText("hello from another app")
        waitFor("the app's copy") { unfinished().size == 1 }
        live.signIn(relay)
        val sheet = "document.querySelector('[data-share-session]') && document.body.innerText.includes('hello from another app')"
        live.waitForPage("the shared text after signing in", sheet)
        live.reopen()
        live.waitForPage("the shared text after loading again", sheet)
        device.pressBack()
        waitFor("the app's copy to be deleted after the user closed it") { unfinished().isEmpty() }
        live.reopen()
        live.waitForPage("the session list", "document.querySelector('.mobile-session-row')")
        Thread.sleep(1000)
        assertEquals("false", live.evaluate("!!document.querySelector('[data-share-session]')"))
    }

    private fun received(intent: Intent): Intent {
        val parcel = Parcel.obtain()
        intent.writeToParcel(parcel, 0)
        parcel.setDataPosition(0)
        return Intent.CREATOR.createFromParcel(parcel).also { parcel.recycle() }
    }

    /** Any app can send these. Hare must not hand its own private files to a page. */
    @Test
    fun onlyFilesOfOtherAppsAreTaken() {
        val own = File(app.cacheDir, "camera/own.png").apply { checkNotNull(parentFile).mkdirs() }.also { it.writeText("private") }
        fun of(address: Uri) = SharedIntent.of(app, Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, address))
        assertNull(of(FileProvider.getUriForFile(app, "${app.packageName}.files", own)))
        // The first names the user of the phone in front of the provider; in the others the @ is written as its code.
        for (user in listOf("0@", "0%40", "1%400%40")) assertNull(user, of("content://$user${app.packageName}.files/camera/own.png".toUri()))
        assertNull(of(Uri.fromFile(File(app.filesDir, "datastore/tickets.json"))))
        assertNull(of("https://example.com/a.png".toUri()))
        assertNull(SharedIntent.of(app, Intent(Intent.ACTION_SEND).setType("text/plain")))
        assertNull(SharedIntent.of(app, Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, "not an address")))
        // Lists with something else in them than their type says, packed the way they come from another app.
        assertNull(SharedIntent.of(app, received(Intent(Intent.ACTION_SEND).putIntegerArrayListExtra(Intent.EXTRA_TEXT, arrayListOf(1, null)))))
        assertNull(SharedIntent.of(app, received(Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(Intent(), null)))))
        val other = inGallery("hare-other.png", byteArrayOf(1, 2, 3))
        val file = checkNotNull(of(other)).files(app).single()
        assertEquals(listOf("hare-other.png", "image/png"), listOf(file.name, file.mime))
        assertArrayEquals(byteArrayOf(1, 2, 3), file.open().use { it.readBytes() })
        own.delete()
    }
}
