package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** A server whose certificate nobody vouches for is never opened, and the user is told why. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class CertificateTest {
    private val relay = LiveRelay.fromArguments()

    @Test
    fun itIsNotAdded() = LivePage.startFresh { live ->
        // Without a scheme https is tried first, and plain http must not follow by itself.
        for (address in listOf(relay.untrustedOrigin, relay.untrustedOrigin.removePrefix("https://"))) {
            live.submit(address)
            live.assertShown(UNTRUSTED)
            assertNull(live.onActivity { it.page })
            screenshot("untrusted-new")
            live.onActivity { it.add() }
            assertTrue("a clean form", device.wait(Until.gone(By.textContains(UNTRUSTED)), TIMEOUT_MS))
        }
        assertEquals(emptyList<Server>(), savedServers())
    }

    /** The certificate of a server that was fine before, for one because it was replaced. */
    @Test
    fun aSavedServerIsNotOpenedButItsOtherAddressIs() = LivePage.startAt(relay.untrustedOrigin, relay.origin) { live ->
        assertRefused(live)
        screenshot("untrusted")
        assertNull("it does answer", device.findObject(By.textContains("Check that the server is running")))
        live.onPage {
            it.load()
            assertEquals(ServerPage.Phase.Loading, it.phase)
        }
        assertRefused(live)
        live.tapTag("switch-server")
        live.assertShown("Servers")
        device.pressBack()
        live.tapText("Use ${relay.origin}")
        live.waitForPage(relay.origin)
    }

    /** Relays can send http visitors on to their https address. */
    @Test
    fun aRedirectThereIsNotFollowedEither() = LivePage.startAt(relay.otherOrigin) { live ->
        live.waitForPage(relay.otherOrigin)
        live.onPage {
            it.load()
            it.webView.loadUrl("${relay.otherOrigin}/moved")
        }
        live.assertShown("The server sends you on to ${relay.untrustedOrigin}")
        live.tapTag("confirm")
        assertRefused(live)
        live.tapText("Use ${relay.otherOrigin}")
        live.waitForPage(relay.otherOrigin)
        assertEquals("only what opened is kept", listOf(ServerOrigin.parse(relay.otherOrigin)), savedServers().single().origins)
    }

    /** The page itself is fine when only something it loads has such a certificate. */
    @Test
    fun aResourceFromThereDoesNotCloseThePage() = LivePage.startAt(relay.otherOrigin) { live ->
        live.waitForPage(relay.otherOrigin)
        val outcome = live.run("return fetch('${relay.untrustedOrigin}/data', { mode: 'no-cors' }).then(() => 'loaded', () => 'refused')")
        assertEquals(JsonPrimitive("refused"), outcome)
        assertEquals(ServerPage.Phase.Shown, live.phase())
    }

    private fun assertRefused(live: LivePage) {
        waitFor("the page to be refused") { (live.phase() as? ServerPage.Phase.Failed)?.refused == true }
        live.assertShown("Cannot open ${relay.untrustedOrigin}")
        live.assertShown(UNTRUSTED)
    }

    private companion object {
        const val UNTRUSTED = "This phone does not trust the server's certificate"
    }
}
