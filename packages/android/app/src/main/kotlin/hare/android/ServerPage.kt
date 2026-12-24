package hare.android

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Message
import android.os.TransactionTooLargeException
import android.view.ViewGroup.LayoutParams
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.IOException
import kotlin.time.Duration.Companion.seconds

/**
 * The phone page of one server in a web view, with the bridge bound to one origin of that server. Another origin or
 * another server gets another ServerPage.
 */
class ServerPage(
    private val context: Context,
    private val app: HareApp,
    val server: Server,
    val origin: ServerOrigin,
    signedIn: Boolean,
    session: SessionRef?,
    private val host: Host,
) : PageRequests {
    /** What the page needs from the activity. */
    interface Host {
        fun openServers()
        fun openNotifications()
        fun openOutside(address: String)
        fun chooseFiles(request: WebChromeClient.FileChooserParams, chosen: ValueCallback<Array<Uri>>)

        /** The server answers from [to] now. Returns true when the user agreed to that address before. */
        fun follow(page: ServerPage, to: ServerOrigin): Boolean
    }

    sealed interface Phase {
        data object Loading : Phase
        data object Shown : Phase
        data class Failed(val reason: String) : Phase
        data class Moved(val to: ServerOrigin) : Phase

        /** The web process died again before the page was up. */
        data object Crashed : Phase
    }

    var phase: Phase by mutableStateOf(Phase.Loading)
        private set

    /** False on the sign-in form, and always for a relay from before the bridge. */
    var signedIn: Boolean by mutableStateOf(signedIn)
        private set

    /** The page is up but has not said hello: an old relay, or no Hare at all. */
    var silent: Boolean by mutableStateOf(false)
        private set

    var appearance: Appearance? by mutableStateOf(null)
        private set

    /** The main frame shows a page of another site: Feishu's sign-in. */
    private var away: Boolean by mutableStateOf(false)
    private var depth: Int by mutableIntStateOf(0)

    /** Back closes something in the page; otherwise it belongs to the system. */
    val handlesBack: Boolean get() = phase == Phase.Shown && (away || depth > 0)

    /** Whether the app itself has to offer another server: the page does so only for people who are signed in. */
    val needsBar: Boolean get() = phase == Phase.Shown && (!signedIn || silent)

    /** The session on screen; stays what it was while the page is out of sight. */
    var session: SessionRef? = session
        private set

    /** The session to go on with at another address of this server. */
    var lastSession: SessionRef? = session
        private set

    /** Holds the web view and keeps it clear of the system bars, the cutout and the keyboard. */
    val container = FrameLayout(context)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val bridge = PageBridge(origin, checkNotNull(context.packageManager.getPackageInfo(context.packageName, 0).versionName), this, app.scope)
    private var greeted = false
    private var silence: Job? = null
    private var popup: WebView? = null

    private var started = false
    private var covered = false

    /** The terminal the page last said it shows. */
    private var visible: SessionRef? = null
    private var closed = false
    private var loadOnStart = false
    private var recovering = false

    var webView: WebView = newWebView()
        private set

    init {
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

    // The relay's page is a React application that keeps its settings in localStorage.
    @SuppressLint("SetJavaScriptEnabled")
    private fun newWebView() = WebView(context).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.setSupportMultipleWindows(true)
        webViewClient = Client()
        webChromeClient = Chrome()
        setBackgroundColor(appearance?.backgroundColor ?: Color.TRANSPARENT)
        bridge.attach(this)
    }

    fun load() {
        recovering = false
        arrive()
    }

    private fun arrive() {
        phase = Phase.Loading
        greeted = false
        setVisible(null)
        silent = false
        silence?.cancel()
        webView.loadUrl(session?.let { "${origin.page}?open=${Uri.encode(it.key)}" } ?: origin.page)
    }

    /** Shows another session of this server. */
    fun goTo(target: SessionRef) {
        session = target
        lastSession = target
        when {
            // It opens the session when it loads.
            loadOnStart -> Unit
            // The page is up, and only the fragment of its address changes (deep-link.js).
            greeted && phase == Phase.Shown && !away -> webView.loadUrl("${origin.page}#open=${Uri.encode(target.key)}")
            else -> load()
        }
    }

    fun start() {
        started = true
        reportViewing()
        if (loadOnStart) {
            loadOnStart = false
            arrive()
        }
    }

    fun stop() {
        started = false
        reportViewing()
    }

    /** A native screen covers the page. It must know: hidden for a minute, it lets go of its connections. */
    fun cover() {
        covered = true
        reportViewing()
        webView.onPause()
    }

    fun uncover() {
        covered = false
        reportViewing()
        webView.onResume()
    }

    private fun setVisible(session: SessionRef?) {
        visible = session
        reportViewing()
    }

    /** What the page last said counts only while it is in sight: a page out of sight may already be frozen. */
    private fun reportViewing() {
        // What it sent before is still handled, but another page may be open by then.
        if (closed) return
        app.viewing = visible?.takeIf { started && !covered }?.let { Viewing(server.id, it) }
    }

    fun back() {
        if (away) arrive() else bridge.emit("back")
    }

    fun networkChanged() {
        if (phase is Phase.Failed) load() else bridge.emit("network")
    }

    /** The job ends when what the page sent before is stored. */
    fun close(): Job {
        scope.cancel()
        setVisible(null)
        closed = true
        container.removeAllViews()
        webView.destroy()
        popup?.destroy()
        return bridge.close()
    }

    override suspend fun hello(): Ticket? {
        // Also when the ticket cannot be read now: the page then says so and offers another try.
        greeted = true
        silent = false
        val ticket = app.tickets.read(server.id)
        app.servers.opened(server, origin)
        recovering = false
        depth = 0
        signedIn = ticket != null
        return ticket
    }

    override suspend fun saveTicket(ticket: Ticket) {
        signedIn = true
        app.tickets.save(server.id, ticket)
    }

    override suspend fun clearTicket(token: String) {
        signedIn = false
        app.tickets.clear(server.id, token)
    }

    override suspend fun identify(info: ServerInfo) {
        // Any server can claim any serverId. Records become one only around a sign-in of this user at this address, and the
        // tickets of the other records are dropped, never handed to this page.
        if (app.tickets.read(server.id)?.username != info.username) return
        app.servers.identified(server.id, info, app.tickets::forget)
    }

    override fun show(appearance: Appearance) {
        this.appearance = appearance
        container.setBackgroundColor(appearance.backgroundColor)
        webView.setBackgroundColor(appearance.backgroundColor)
    }

    private val clipboard get() = context.getSystemService(ClipboardManager::class.java)

    override fun copy(text: String) {
        try {
            clipboard.setPrimaryClip(ClipData.newPlainText(null, text))
        } catch (error: RuntimeException) {
            // More than the system passes between two processes (about a megabyte).
            if (error.cause is TransactionTooLargeException) throw IOException("too long for the clipboard") else throw error
        }
    }

    override fun paste(): String = clipboard.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()

    override fun backDepth(depth: Int) {
        this.depth = depth
    }

    override fun visibleSession(session: SessionRef?) {
        setVisible(session)
        // A hidden page reports null, but the user is still in that session when it comes back.
        if (session != null || (started && !covered)) this.session = session
        if (session != null) lastSession = session
    }

    override fun openServers() = host.openServers()

    override fun openNotifications() = host.openNotifications()

    override suspend fun readShare(id: String, index: Int, offset: Long): ShareChunk = app.shares.read(id, index, offset)

    override suspend fun finishShare(id: String) = app.shares.finish(id)

    override suspend fun listening() = offerShares()

    /** Hands the page what other apps shared and no page has finished with. */
    suspend fun offerShares() = app.shares.unfinished().forEach(bridge::offer)

    private fun fail(reason: String) {
        phase = Phase.Failed(reason)
    }

    private fun waitForHello() {
        silence?.cancel()
        silence = scope.launch {
            delay(HELLO_TIMEOUT)
            silent = !greeted
            // It has been up for a while, so the next crash is a first one again.
            recovering = false
        }
    }

    private fun recover() {
        setVisible(null)
        val dead = webView
        webView = newWebView()
        if (covered) webView.onPause()
        container.removeView(dead)
        container.addView(webView, LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        dead.destroy()
        when {
            recovering -> phase = Phase.Crashed
            // Out of sight the system takes the web process to free memory; a new one would only be taken again.
            !started -> loadOnStart = true
            else -> arrive()
        }
        recovering = true
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            val address = request.url.toString()
            when (val route = Navigation.route(origin, address, arriving = phase == Phase.Loading && request.isRedirect)) {
                Route.Stay -> return false
                is Route.Load -> view.loadUrl(route.address)
                is Route.Moved -> if (!host.follow(this@ServerPage, route.origin)) phase = Phase.Moved(route.origin)
                Route.Outside -> host.openOutside(address)
                Route.Refuse -> Unit
            }
            return true
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            away = ServerOrigin.parse(url) != origin
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            // A failed load also shows WebView's own error page, which must not replace the reason.
            if (phase != Phase.Loading) return
            phase = Phase.Shown
            if (!greeted) waitForHello()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) fail(error.description.toString())
        }

        /** An entry whose relay is gone answers 502 or 503 in its place. */
        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && phase == Phase.Loading) fail("HTTP ${response.statusCode}")
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (phase == Phase.Loading) fail(context.getString(R.string.certificate_not_trusted))
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recover()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        /** Kept out of the system log: a failed WebSocket is reported with its address, and the ticket is part of it. */
        override fun onConsoleMessage(message: ConsoleMessage) = true

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            popup?.destroy()
            popup = WebView(context).also {
                it.webViewClient = PopupClient()
                (resultMsg.obj as WebView.WebViewTransport).webView = it
            }
            resultMsg.sendToTarget()
            return true
        }

        override fun onShowFileChooser(view: WebView, chosen: ValueCallback<Array<Uri>>, request: FileChooserParams): Boolean {
            host.chooseFiles(request, chosen)
            return true
        }
    }

    /** `target=_blank` and `window.open`: the new window only tells its address, which opens outside. */
    private inner class PopupClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val address = request.url.toString()
            if (Navigation.opensOutside(address)) host.openOutside(address)
            // Not from within its own callback.
            scope.launch {
                if (popup == view) popup = null
                view.destroy()
            }
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (popup == view) popup = null
            view.destroy()
            return true
        }
    }

    private companion object {
        val HELLO_TIMEOUT = 10.seconds
    }
}
