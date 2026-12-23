package hare.android

import android.content.Context
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** The system WebView: updated through the app store, so an old one can be on any Android version. */
object WebViewVersion {
    /** The page uses `URL.canParse`, which Chromium has since 120. */
    const val MINIMUM = 120

    /** The installed version when it is too old to show the page safely; null when it is fine. */
    fun tooOld(context: Context): String? {
        val version = WebViewCompat.getCurrentWebViewPackage(context)?.versionName ?: return "–"
        val major = version.substringBefore('.').toIntOrNull() ?: 0
        // Without the listener the bridge could not tell who is asking, so there is no page without it.
        val safeBridge = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        return version.takeIf { major < MINIMUM || !safeBridge }
    }
}
