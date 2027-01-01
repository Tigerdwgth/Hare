package hare.android

import android.Manifest
import android.app.Activity
import android.app.Instrumentation
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.MediaStore
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.webkit.WebViewCompat
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.OutputStream
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.ceil

/** The relay's page inside the app, used like a person does. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 33)
class PageTest {
    private val relay = LiveRelay.fromArguments()
    private val session = SessionRef(relay.machineId, relay.sessionId)

    @Test
    fun theTicketIsStoredEncryptedAndNowhereElse() = LivePage.open(relay) { live ->
        live.signIn(relay)
        val server = savedServers().single()
        waitFor("the ticket") { savedTicket(server) != null }
        live.reopen()
        live.waitForPage("the session list without signing in", "document.querySelector('.mobile-session-row')")
        screenshot("signed-in")
        val token = checkNotNull(savedTicket(server)).token
        assertEquals("the search finds what is there", true, filesWith(server.id).any { it.name == "servers.json" })
        assertEquals(emptyList<File>(), filesWith(token))
    }

    /** Every file of the app, web storage included, that holds [text] in one of the encodings Chromium uses. */
    private fun filesWith(text: String): List<File> {
        val patterns = listOf(Charsets.UTF_8, Charsets.UTF_16LE).map { text.toByteArray(it).toString(Charsets.ISO_8859_1) }
        return app.dataDir.walkTopDown().filter { it.isFile && it.canRead() }.filter { file ->
            val content = file.readBytes().toString(Charsets.ISO_8859_1)
            patterns.any { it in content }
        }.toList()
    }

    @Test
    fun typingBelowTheTerminalAboveTheKeyboard() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        live.tap(LivePage.COMPOSER)
        waitFor("the keyboard") { live.keyboardHeight() > 0 }
        val keys = live.box("document.querySelector('.mobile-terminal-keys')")
        screenshot("keyboard")
        val (screenHeight, density) = live.onPage { it.container.rootView.height to it.container.resources.displayMetrics.density }
        val keyboardTop = screenHeight - live.keyboardHeight()
        // The page lays out in whole CSS pixels, so its last one may be cut.
        assertTrue("the keys end at ${keys.bottom}, the keyboard starts at $keyboardTop", keys.bottom <= keyboardTop + ceil(density))
        assertTrue("room is made for the keyboard once, not twice", keyboardTop - keys.bottom < 24 * density)
        live.enter("echo hare-$((40+2))")
        live.waitForOutput("hare-42")
        screenshot("terminal")
    }

    @Test
    fun turningThePhoneKeepsThePage() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        live.evaluate("globalThis.hareSameDocument = true")
        try {
            device.setOrientationLeft()
            live.waitForPage("the wide page", "innerWidth > innerHeight")
            assertEquals("true", live.evaluate("!!globalThis.hareSameDocument"))
            screenshot("landscape")
        } finally {
            device.setOrientationNatural()
            device.unfreezeRotation()
        }
        live.waitForPage("the tall page", "innerWidth < innerHeight")
        live.waitForTerminal()
    }

    @Test
    fun backClosesWhatIsOpenInThePageAndThenLeavesTheApp() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        assertFalse(live.onPage { it.handlesBack })
        live.tap("document.querySelector('[aria-label=\"Sessions\"]')")
        waitFor("the drawer") { live.onPage { it.handlesBack } }
        device.pressBack()
        waitFor("the drawer to close") { !live.onPage { it.handlesBack } }
        live.waitForTerminal()
        assertEquals(session, live.onPage { it.session })
        device.pressBack()
        waitFor("the launcher") { device.currentPackageName != app.packageName }
    }

    @Test
    fun aPictureInADocumentIsEnlargedAndBackClosesIt() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.tap("document.querySelector('[aria-label=\"Session actions\"]')")
        live.tap("[...document.querySelectorAll('[role=dialog] button')].find(e => e.textContent.startsWith('Project docs'))")
        live.tap("document.querySelector('[data-doc-path=\"README.md\"]')")
        val (inTheDocument, place) = "document.querySelector('.md-body img')" to "document.querySelector('[data-doc-scroll]').scrollTop"
        live.box(inTheDocument)
        val before = live.evaluate(place)
        assertTrue("$before is further down than the top", before.toDouble() > 100)
        live.tap(inTheDocument)
        val picture = "document.querySelector('.enlarged img')"
        val (x, y) = live.box(picture).let { (it.left + it.right) / 2 to (it.top + it.bottom) / 2 }
        // Not live.box: it brings an element into view, and that moves a picture which is larger than the window or still growing.
        fun place() = live.evaluate("(({ width, left, top, height }) => [width, left + width / 2, top + height / 2])($picture.getBoundingClientRect())")
            .let { Json.decodeFromString<List<Double>>(it) }
        val (whole, middleX, middleY) = place()
        fun isEnlarged(times: Double) = place().let { (width, nowX, nowY) -> abs(width - whole * times) < 1 && abs(nowX - middleX) < 1 && abs(nowY - middleY) < 1 }
        tapTwice(x, y)
        waitFor("two taps to enlarge what is under the finger") { isEnlarged(2.5) }
        tapTwice(x, y)
        waitFor("two more to bring it back") { isEnlarged(1.0) }
        live.spread(picture, 240)
        waitFor("two fingers to enlarge it") { place().first() > whole * 1.5 }
        device.pressBack()
        live.waitForPage("the document without it", "!document.querySelector('.enlarged') && $inTheDocument?.checkVisibility()")
        assertEquals("the document is where it was", before, live.evaluate(place))
    }

    /** A tablet with a keyboard: nobody has touched the page since the app was opened, with a finger or with the keys. */
    @Test
    fun onATabletAKeyboardTypesIntoTheSessionWithoutATouch() {
        device.executeShellCommand("wm size 2560x1600")
        device.executeShellCommand("wm density 320")
        try {
            LivePage.open(relay) { live ->
                live.signIn(relay)
                live.openSession(relay)
            }
            for (touched in listOf(true, false)) {
                instrumentation.setInTouchMode(touched)
                LivePage.start { live ->
                    live.waitForTerminal()
                    live.type("typed")
                    live.waitForPage("all the letters in the input box, touched: $touched", "${LivePage.COMPOSER}.value === 'typed'")
                    device.pressHome()
                    waitFor("the page to know it is hidden") { live.evaluate("document.visibilityState") == "\"hidden\"" }
                    comeBackFromTheHomeScreen()
                    waitFor("the page to be in front") { live.onPage { it.webView.hasWindowFocus() } && live.evaluate("document.visibilityState") == "\"visible\"" }
                    live.type("more")
                    live.waitForPage("the letters after coming back, touched: $touched", "${LivePage.COMPOSER}.value === 'typedmore'")
                    device.pressEnter()
                    live.waitForPage("the line to be sent, touched: $touched", "${LivePage.COMPOSER}.value === ''")
                }
            }
        } finally {
            device.executeShellCommand("wm size reset")
            device.executeShellCommand("wm density reset")
        }
    }

    private fun comeBackFromTheHomeScreen() = instrumentation.targetContext.startActivity(
        checkNotNull(app.packageManager.getLaunchIntentForPackage(app.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )

    /** Android takes the web process of an app in the background when it needs the memory. */
    @Test
    fun theSessionComesBackWithTheAppWhenTheWebProcessWasTakenMeanwhile() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        device.pressHome()
        waitFor("the page to know it is hidden") { live.evaluate("document.visibilityState") == "\"hidden\"" }
        assertEquals("still the session to come back to", session, live.onPage { it.session })
        val dead = live.terminateWebProcess()
        waitFor("a new web view") { live.onPage { it.webView } !== dead }
        Thread.sleep(2000)
        assertNull("nothing is loaded out of sight", live.onPage { it.webView.url })
        comeBackFromTheHomeScreen()
        live.waitForNewDocument()
        live.waitForTerminal()
        assertEquals(session, live.onPage { it.session })
    }

    /** On the way out the window goes first. Until Android says that the app is stopped, the page already knows it is hidden. */
    @Test
    fun theSessionStaysWhenThePageIsHiddenBeforeTheAppIsStopped() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        live.onActivity { it.setVisible(false) }
        waitFor("the page to say that no terminal is in sight") { !live.onPage { it.showsTerminal } }
        assertEquals("still the session to come back to", session, live.onPage { it.session })
        live.onActivity { it.setVisible(true) }
        waitFor("the terminal to be in sight again") { live.onPage { it.showsTerminal } }
    }

    @Test
    fun aPageThatKeepsCrashingIsExplained() = LivePage.open(relay) { live ->
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS)
        // Each new process dies before its page can say hello.
        while (live.phase() != ServerPage.Phase.Crashed && System.nanoTime() < deadline) live.onPage { WebViewCompat.getWebViewRenderProcess(it.webView)?.terminate() }
        live.assertShown("The page keeps crashing")
        screenshot("crashed")
        live.tapTag("retry")
        live.waitForPage(relay.origin)
        live.waitForPage("the sign-in page", "document.querySelector('form, button[data-locale]')")
    }

    /** What Android does when it restarts the app where the user left it. */
    @Test
    fun theSessionComesBackAfterTheActivityWasRecreated() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        live.recreate()
        live.waitForPage(relay.origin)
        live.waitForTerminal()
        assertEquals(session, live.onPage { it.session })
    }

    @Test
    fun theSessionComesBackAfterTheWebProcessDied() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        live.enter("echo before-$((1+1))")
        live.waitForOutput("before-2")
        val dead = live.terminateWebProcess()
        waitFor("a new web view") { live.onPage { it.webView } !== dead }
        live.waitForNewDocument()
        live.waitForTerminal()
        assertEquals(session, live.onPage { it.session })
        live.enter("echo after-$((1+2))")
        live.waitForOutput("after-3")
    }

    @Test
    fun copyAndPasteUseThePhonesClipboard() = LivePage.open(relay) { live ->
        val clipboard = app.getSystemService(ClipboardManager::class.java)
        live.signIn(relay)
        live.openSession(relay)
        live.enter("echo copied-$((3+4))")
        live.waitForOutput("copied-7")
        live.tap(MORE_KEYS)
        live.tap("document.querySelector('[aria-label^=\"Copy the selection\"]')")
        waitFor("the copy") { live.onActivity { clipboard.primaryClip }?.getItemAt(0)?.text?.contains("copied-7") == true }

        live.onActivity { clipboard.setPrimaryClip(ClipData.newPlainText(null, "echo pasted-$((5+6))")) }
        live.tap(MORE_KEYS)
        live.tap("document.querySelector('[aria-label^=\"Paste clipboard\"]')")
        live.waitForOutput("echo pasted-")
        live.tap(LivePage.SEND)
        live.waitForOutput("pasted-11")
    }

    @Test
    fun linksOpenOutsideAndThePageStays() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.evaluate("globalThis.hareSameDocument = true")
        Outgoing.capture(Intent.ACTION_VIEW, { Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null) }) { opened ->
            fun assertOpens(address: String) = assertEquals(address, opened.next().dataString)

            live.evaluate(LINK.format("https://example.com/new-window", "_blank"))
            live.tap("document.getElementById('hare-link')")
            assertOpens("https://example.com/new-window")
            live.evaluate(LINK.format("https://example.com/same-window", "_self"))
            live.tap("document.getElementById('hare-link')")
            assertOpens("https://example.com/same-window")
            live.evaluate("document.getElementById('hare-link').onclick = (e) => { e.preventDefault(); window.open('${relay.previewUrl}', '_blank', 'noopener,noreferrer'); }")
            live.tap("document.getElementById('hare-link')")
            assertOpens(relay.previewUrl)
            live.evaluate(LINK.format("https://docs.feishu.cn/docx/x", "_blank"))
            live.tap("document.getElementById('hare-link')")
            assertOpens("https://docs.feishu.cn/docx/x")
            live.evaluate(LINK.format("mailto:alice@example.com", "_self"))
            live.tap("document.getElementById('hare-link')")
            assertOpens("mailto:alice@example.com")
            live.evaluate(LINK.format("intent://x#Intent;action=android.intent.action.VIEW;scheme=https;end", "_self"))
            live.tap("document.getElementById('hare-link')")
            Thread.sleep(2000)
            assertNull("an intent: link does nothing", opened.intents.poll())
        }
        assertEquals("true", live.evaluate("!!globalThis.hareSameDocument"))
        live.open("${relay.origin}/m")
        live.evaluate("globalThis.hareLeaving = true; location.href = '/?feishu=sync_denied'")
        live.waitForNewDocument()
        assertEquals("\"/m\"", live.evaluate("location.pathname"))
    }

    @Test
    fun aPickedPhotoIsUploaded() = LivePage.open(relay) { live ->
        val photo = File(app.cacheDir, "camera/hare-picked.png").apply { checkNotNull(parentFile).mkdirs() }
        photo.outputStream().use(::writePicture)
        val picked = Intent().setData(FileProvider.getUriForFile(app, "${app.packageName}.files", photo))
        live.signIn(relay)
        live.openSession(relay)
        // The system's picker is another app; its answer is a file like this one.
        Outgoing.capture(MediaStore.ACTION_PICK_IMAGES, { Instrumentation.ActivityResult(Activity.RESULT_OK, picked) }) { opened ->
            live.tap(MORE_KEYS)
            live.tap(PICK_FILES)
            live.assertShown("Add a picture or file")
            screenshot("file-chooser")
            live.tapText("Cancel")
            // The page can ask again after the user changed their mind.
            live.tap(MORE_KEYS)
            live.tap(PICK_FILES)
            live.tapText("Choose photos")
            assertEquals("image/*", opened.next().type)
        }
        live.waitForCard("hare-picked")
        live.tap(LivePage.SEND)
        live.waitForOutput("hare-picked")
    }

    @Test
    fun aNewPhotoIsUploaded() = LivePage.open(relay) { live ->
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
        live.signIn(relay)
        live.openSession(relay)
        // The emulator has no camera; like the camera app, this writes a picture where the request says.
        val camera = { request: Intent ->
            val target = checkNotNull(request.getParcelableExtra(MediaStore.EXTRA_OUTPUT, Uri::class.java))
            checkNotNull(app.contentResolver.openOutputStream(target)).use(::writePicture)
            Instrumentation.ActivityResult(Activity.RESULT_OK, null)
        }
        Outgoing.capture(MediaStore.ACTION_IMAGE_CAPTURE, camera) { opened ->
            live.tap(MORE_KEYS)
            live.tap(PICK_FILES)
            live.tapText("Take a photo")
            opened.next()
        }
        live.waitForCard("photo-")
    }

    /** packages/mobile-e2e/page/dialogs.html: each button asks one question and writes down the answer. */
    @Test
    fun thePageCanAsk() = LivePage.startAt(relay.otherOrigin) { live ->
        live.waitForPage(relay.otherOrigin)
        for ((kind, message, button, answer) in listOf(
            Question("alert", "Saved", "accept", "undefined"),
            Question("confirm", "Delete the folder?", "accept", "true"),
            Question("confirm", "Delete the folder?", "cancel", "false"),
            Question("prompt", "New name", "accept", "notes"),
            Question("prompt", "New name", "cancel", "null"),
        )) {
            live.tap(askButton(kind))
            live.assertShown(message)
            assertNull("the server's own page is not named", device.findObject(By.textContains(relay.otherOrigin)))
            if (button == "cancel") screenshot("dialog-$kind")
            live.tapTag(button)
            live.assertInPage("$kind answered $answer")
        }
        live.tap(askButton("confirm"))
        live.assertShown("Delete the folder?")
        device.pressBack()
        live.assertInPage("confirm answered false")
    }

    private fun askButton(kind: String) = "document.querySelector('[data-kind=$kind]')"

    private data class Question(val kind: String, val message: String, val button: String, val answer: String)

    @Test
    fun aQuestionOfAnotherSiteSaysWhoAsks() = LivePage.open(relay) { live ->
        live.open("${relay.otherOrigin}/m")
        live.tap(askButton("confirm"))
        live.assertShown("Delete the folder?")
        live.assertShown(relay.otherOrigin)
        screenshot("dialog-other-site")
        // Leaving the page answers what it asked, or the web view would wait for ever.
        live.onPage { it.load() }
        live.waitForPage("the relay's page", "location.origin === '${relay.origin}' && document.readyState === 'complete'")
        assertNull(live.onPage { it.question })
    }

    private fun writePicture(output: OutputStream) {
        Bitmap.createBitmap(20, 10, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, output)
    }

    @Test
    fun aNetworkChangeReachesThePage() = LivePage.open(relay) { live ->
        live.evaluate("globalThis.hareEvents = []; { const page = hareNative.onmessage; hareNative.onmessage = (e) => { hareEvents.push(JSON.parse(e.data).type); page(e); }; }")
        val events = "hareEvents.filter(type => type === 'network').length"
        try {
            // The tests run on mobile data (device-tests.sh).
            device.executeShellCommand("svc wifi enable")
            live.waitForPage("the event of Wi-Fi", "$events === 1")
            device.executeShellCommand("svc wifi disable")
            live.waitForPage("the event of mobile data", "$events === 2")
        } finally {
            device.executeShellCommand("svc wifi disable")
        }
    }

    private companion object {
        const val MORE_KEYS = "document.querySelector('.mobile-terminal-dock [aria-label=\"More\"]')"

        /** In the panel of that key. */
        const val PICK_FILES = "document.querySelector('[aria-label^=\"Add images or files\"]')"

        /** A link in front of the page, to an address and a window. */
        const val LINK = "document.getElementById('hare-link')?.remove(); { const a = document.createElement('a'); a.id = 'hare-link'; a.href = '%s'; a.target = '%s';" +
            " a.textContent = 'link'; a.style.cssText = 'position:fixed;top:40%%;left:20%%;width:60%%;height:80px;z-index:9999;background:orange'; document.body.append(a); }"
    }
}
