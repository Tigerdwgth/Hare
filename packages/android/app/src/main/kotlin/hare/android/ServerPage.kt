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
import android.view.View
import android.view.ViewGroup.LayoutParams
import android.webkit.ConsoleMessage
import android.webkit.JsPromptResult
import android.webkit.JsResult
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
import androidx.core.net.toUri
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

        /** @param refused the app turned the server down because of its certificate; whether it can be reached is not the question */
        data class Failed(val reason: String, val refused: Boolean = false) : Phase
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

    /** What the page asks the user and waits for. */
    var question: PageQuestion? by mutableStateOf(null)
        private set

    /** The main frame shows a page of another site: Feishu's sign-in. */
    private var away: Boolean by mutableStateOf(false)
    private var depth: Int by mutableIntStateOf(0)

    /** The page keeps clear of the system bars and the camera by itself. The page of an older relay does not. */
    private var knowsEdges: Boolean by mutableStateOf(false)
    private var edges: Edges? = null

    /** The page reaches up to the edges of the screen, below the bar with "switch server" if that is there. */
    val fillsScreen: Boolean get() = phase == Phase.Shown && knowsEdges && !away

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

    /** Where the main frame was last sent, redirects included. */
    private var destination: Uri = Uri.EMPTY

    /** Holds the web view and keeps it clear of the keyboard, and of the system bars and the cutout when the page does not do that. */
    val container = FrameLayout(context)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val bridge = PageBridge(origin, checkNotNull(context.packageManager.getPackageInfo(context.packageName, 0).versionName), this, app.scope)
    private var greeted = false
    private var silence: Job? = null
    private var popup: WebView? = null

    private var started = false
    private var covered = false

    /** The terminal the page last said it shows. */
    private var visible: SessionRef? by mutableStateOf(null)

    /** A terminal is dark in both themes. */
    val showsTerminal: Boolean get() = visible != null
    private var closed = false
    private var loadOnStart = false
    private var recovering = false

    var webView: WebView = newWebView()
        private set

    init {
        container.addView(webView, LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            val padding = Edges.padding(insets, fills = knowsEdges && !away)
            view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
            val now = Edges.of(insets, context.resources.displayMetrics.density)
            if (now != edges) {
                edges = now
                if (knowsEdges) bridge.edges(now)
            }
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
        // A hardware keyboard types into what has the focus. Opened with its keys, Android gives that to the window's first view; opened with a
        // finger, to nothing until the first letter, and while it then connects the keyboard anew it can drop the second one.
        addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(view: View) {
                view.requestFocus()
            }

            override fun onViewDetachedFromWindow(view: View) = Unit
        })
    }

    fun load() {
        recovering = false
        arrive()
    }

    private fun arrive() {
        phase = Phase.Loading
        greeted = false
        layOut(knowsEdges = false)
        changeVisible(null)
        silent = false
        silence?.cancel()
        dismissQuestion()
        go(session?.let { "${origin.page}?open=${Uri.encode(it.key)}" } ?: origin.page)
    }

    private fun go(address: String) {
        destination = address.toUri()
        webView.loadUrl(address)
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

    private fun changeVisible(session: SessionRef?) {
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
        dismissQuestion()
        changeVisible(null)
        closed = true
        container.removeAllViews()
        webView.destroy()
        popup?.destroy()
        return bridge.close()
    }

    /** Makes room around the page again when somebody else has to do it from now on. */
    private fun layOut(knowsEdges: Boolean = this.knowsEdges, away: Boolean = this.away) {
        if (knowsEdges == this.knowsEdges && away == this.away) return
        this.knowsEdges = knowsEdges
        this.away = away
        ViewCompat.requestApplyInsets(container)
    }

    override suspend fun hello(hears: Set<String>): Ticket? {
        layOut(knowsEdges = PageBridge.EDGES in hears)
        // Also when this fails: the page then says so and offers another try.
        greeted = true
        silent = false
        val ticket = try {
            app.tickets.read(server.id).also { remember() }
        } catch (trouble: IOException) {
            // The page has no way to another server then, so the app's bar must offer it.
            signedIn = false
            throw trouble
        }
        recovering = false
        depth = 0
        signedIn = ticket != null
        return ticket
    }

    /** The app starts with this server and address from now on. When that cannot be written, a server the app has opens all the same. */
    private suspend fun remember() {
        try {
            app.servers.opened(server, origin)
        } catch (notWritten: IOException) {
            // Without a record its sign-in would belong to nothing.
            if (app.servers.current()[server.id] == null) throw notWritten
        }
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
        if (app.tickets.read(server.id)?.username != info.username) return
        app.servers.identified(server.id, info)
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
        changeVisible(session)
        // A hidden page reports null, but the user is still in that session when it comes back. On the way out the window
        // is hidden first, and the page says so before Android stops the app.
        if (session != null || (started && !covered && webView.windowVisibility == View.VISIBLE)) this.session = session
        if (session != null) lastSession = session
    }

    override fun openServers() = host.openServers()

    override fun openNotifications() = host.openNotifications()

    override suspend fun readShare(id: String, index: Int, offset: Long): ShareChunk = app.shares.read(id, index, offset)

    override suspend fun finishShare(id: String) = app.shares.finish(id)

    override suspend fun listening() {
        if (knowsEdges) edges?.let(bridge::edges)
        offerShares()
    }

    /** Hands the page what other apps shared and no page has finished with. */
    suspend fun offerShares() = app.shares.unfinished().forEach(bridge::offer)

    /** A page asks one thing at a time, but frames of another process may ask as well. The last one counts. */
    private fun ask(question: PageQuestion): Boolean {
        dismissQuestion()
        this.question = question
        return true
    }

    fun answerQuestion(text: String) {
        question?.accept(text)
        question = null
    }

    /** Also when the page goes away: WebView needs an answer to everything it asked. */
    fun dismissQuestion() {
        question?.cancel()
        question = null
    }

    private fun fail(reason: String, refused: Boolean = false) {
        phase = Phase.Failed(reason, refused)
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
        dismissQuestion()
        changeVisible(null)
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
                Route.Stay -> {
                    destination = request.url
                    return false
                }
                is Route.Load -> go(route.address)
                is Route.Moved -> if (!host.follow(this@ServerPage, route.origin)) phase = Phase.Moved(route.origin)
                Route.Outside -> host.openOutside(address)
                Route.Refuse -> Unit
            }
            return true
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            layOut(away = ServerOrigin.parse(url) != origin)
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

        /** WebView reports nothing else about a page it dropped here, and does not say which frame asked. */
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            // One resource that is refused does not close the page.
            if (error.url.toUri().document() == destination.document()) fail(context.getString(CertificateProblem.of(error).explanation), refused = true)
        }

        /** Without the query, in which WebView and [Uri.encode] do not escape the same characters. */
        private fun Uri.document(): Uri = buildUpon().clearQuery().fragment(null).build()

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recover()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        /** Kept out of the system log: a failed WebSocket is reported with its address, and the ticket is part of it. */
        override fun onConsoleMessage(message: ConsoleMessage) = true

        // WebView's own dialogs name the host of every page, the server's too, and leave out the port.
        override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult) =
            ask(PageQuestion(PageQuestion.Kind.ALERT, stranger(url), message, "", result))

        override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult) =
            ask(PageQuestion(PageQuestion.Kind.CONFIRM, stranger(url), message, "", result))

        override fun onJsPrompt(view: WebView, url: String, message: String, defaultValue: String, result: JsPromptResult) =
            ask(PageQuestion(PageQuestion.Kind.PROMPT, stranger(url), message, defaultValue, result))

        /** The address of a page that is not the server's own. */
        private fun stranger(url: String): String? = ServerOrigin.parse(url).let { if (it == origin) null else it?.text ?: url }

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
