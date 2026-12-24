package hare.android

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.net.http.SslError
import android.view.ViewGroup.LayoutParams
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.graphics.Insets
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** The phone page of one relay in a web view, with the bridge bound to that relay's origin. */
class ServerPage(private val context: Context, val origin: ServerOrigin) {
    sealed interface Phase {
        data object Loading : Phase
        data object Shown : Phase
        data class Failed(val reason: String) : Phase
    }

    var phase: Phase by mutableStateOf(Phase.Loading)
        private set

    val webView = WebView(context)

    /** Where the main frame was last sent, redirects included. */
    private var destination: Uri = Uri.EMPTY

    /** Holds the web view and keeps it clear of the system bars, the cutout and the keyboard. */
    val container = FrameLayout(context)

    init {
        // The relay's page is a React application that keeps its settings in localStorage.
        @SuppressLint("SetJavaScriptEnabled")
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.webViewClient = Client()
        // Its defaults show the page's alert(), confirm() and prompt(). Without a client they are all answered "cancelled".
        webView.webChromeClient = WebChromeClient()
        PageBridge(origin, checkNotNull(context.packageManager.getPackageInfo(context.packageName, 0).versionName)).attach(webView)

        container.addView(webView, LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            val padding = insets.getInsets(types)
            view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
            // Zeroed, not consumed: WebView still hears about the change but does not make room a second time.
            // https://developer.android.com/develop/ui/views/layout/webapps/understand-window-insets
            WindowInsetsCompat.Builder(insets).setInsets(types, Insets.NONE).build()
        }
    }

    fun load() {
        phase = Phase.Loading
        destination = origin.page.toUri()
        webView.loadUrl(origin.page)
    }

    fun close() {
        container.removeView(webView)
        webView.destroy()
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.isForMainFrame) destination = request.url
            return false
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            // A failed load also shows WebView's own error page, which must not replace the reason.
            if (phase is Phase.Loading) phase = Phase.Shown
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) phase = Phase.Failed(error.description.toString())
        }

        /** WebView reports nothing else about a page it dropped here, and does not say which frame asked. */
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (error.url.toUri().withoutFragment() != destination.withoutFragment()) return
            phase = Phase.Failed(
                context.getString(
                    when (error.primaryError) {
                        SslError.SSL_UNTRUSTED -> R.string.certificate_untrusted
                        SslError.SSL_IDMISMATCH -> R.string.certificate_other_name
                        SslError.SSL_DATE_INVALID, SslError.SSL_EXPIRED, SslError.SSL_NOTYETVALID -> R.string.certificate_date
                        else -> R.string.certificate_invalid
                    },
                ),
            )
        }

        private fun Uri.withoutFragment(): Uri = buildUpon().fragment(null).build()
    }
}
