package hare.android

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** What a page asks of the app, and what a page that cannot be trusted gets. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class PageTest {
    private val relay = LiveRelay.fromArguments()

    /** packages/mobile-e2e/page/dialogs.html: each button asks one question and writes down the answer. */
    @Test
    fun thePageCanAsk() = LivePage.open(relay.otherOrigin) {
        for ((kind, message, button, answer) in listOf(
            Question("alert", "Saved", OK, "undefined"),
            Question("confirm", "Delete the folder?", OK, "true"),
            Question("confirm", "Delete the folder?", CANCEL, "false"),
            Question("prompt", "New name", OK, "notes"),
            Question("prompt", "New name", CANCEL, "null"),
        )) {
            assertShown("Run $kind")
            device.findObject(By.text("Run $kind")).click()
            assertShown(message)
            if (button == CANCEL) screenshot("dialog-$kind")
            device.wait(Until.findObject(By.res(button)), TIMEOUT_MS).click()
            assertShown("$kind answered $answer")
        }
    }

    @Test
    fun aCertificateNobodyVouchesForIsExplained() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            submitAddress(relay.untrustedOrigin)
            assertShown("Cannot open ${relay.untrustedOrigin}")
            assertShown(UNTRUSTED)
            screenshot("untrusted")

            val live = LivePage(scenario)
            live.onPage {
                it.load()
                assertEquals(ServerPage.Phase.Loading, it.phase)
            }
            assertTrue("after trying again", live.waitForFailure().startsWith(UNTRUSTED))
        }
    }

    /** Relays can send http visitors on to their https address. */
    @Test
    fun aRedirectToSuchACertificateIsExplained() = LivePage.open(relay.otherOrigin) { live ->
        live.onPage { it.webView.loadUrl("${relay.otherOrigin}/moved") }
        assertTrue(live.waitForFailure().startsWith(UNTRUSTED))
    }

    /** The page itself is fine when only something it loads has such a certificate. */
    @Test
    fun aResourceWithSuchACertificateDoesNotCloseThePage() = LivePage.open(relay.otherOrigin) { live ->
        val outcome = live.run("return fetch('${relay.untrustedOrigin}/data', { mode: 'no-cors' }).then(() => 'loaded', () => 'refused')")
        assertEquals(JsonPrimitive("refused"), outcome)
        assertEquals(ServerPage.Phase.Shown, live.phase())
    }

    private data class Question(val kind: String, val message: String, val button: String, val answer: String)

    private companion object {
        const val OK = "android:id/button1"
        const val CANCEL = "android:id/button2"
        const val UNTRUSTED = "This phone does not trust the server's certificate"
    }
}
