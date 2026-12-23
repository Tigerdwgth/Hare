package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import org.junit.Test
import org.junit.runner.RunWith

/** The system image of API 29 has a WebView from before the page's minimum. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(maxSdkVersion = 29)
class OldWebViewTest {
    @Test
    fun anOldWebViewStopsAtTheUpdateScreen() = LivePage.startFresh { live ->
        live.assertShown("Update Android System WebView")
        live.assertShown("Hare needs version ${WebViewVersion.MINIMUM} or later")
        screenshot("old-webview")
    }
}
