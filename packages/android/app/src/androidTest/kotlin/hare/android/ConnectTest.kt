package hare.android

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConnectTest {
    @Test
    @SdkSuppress(minSdkVersion = 30)
    fun badAddressesAndUnreachableServersAreExplained() {
        ActivityScenario.launch(MainActivity::class.java).use {
            submit("workbox")
            assertShown("This is not a server address")
            // Nothing listens on this port of the emulator itself.
            submit("http://127.0.0.1:47123")
            assertShown("Cannot open http://127.0.0.1:47123")
            assertShown("Try again")
            screenshot("unreachable")
            device.findObject(By.text("Use another address")).click()
            // A documentation address: nobody answers, so the app is still loading when the person gives up.
            submit("http://192.0.2.1")
            assertShown("Use another address")
            device.findObject(By.text("Use another address")).click()
            assertNotNull(device.wait(Until.findObject(By.res("server-address")), TIMEOUT_MS))
        }
    }

    /** The system image of API 29 has a WebView from before the page's minimum. */
    @Test
    @SdkSuppress(maxSdkVersion = 29)
    fun anOldWebViewStopsAtTheUpdateScreen() {
        ActivityScenario.launch(MainActivity::class.java).use {
            assertShown("Update Android System WebView")
            assertShown("Hare needs version ${WebViewVersion.MINIMUM} or later")
            screenshot("old-webview")
        }
    }

    private fun submit(address: String) {
        val field = device.wait(Until.findObject(By.res("server-address")), TIMEOUT_MS)
        assertNotNull("the address field", field)
        field.text = address
        device.wait(Until.findObject(By.res("connect").enabled(true)), TIMEOUT_MS).click()
    }

    private fun assertShown(text: String) = assertNotNull(text, device.wait(Until.findObject(By.textStartsWith(text)), TIMEOUT_MS))
}
