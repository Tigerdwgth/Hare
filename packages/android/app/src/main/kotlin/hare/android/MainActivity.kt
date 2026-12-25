package hare.android

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.WebStorage
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

class MainActivity : ComponentActivity(), ServerPage.Host, ServerPageActions, ServersActions {
    private enum class Screen { PAGE, SERVERS, ADD, NOTIFICATIONS }

    private val app get() = application as HareApp

    /** The open server. It stays loaded while the native screens are in front. */
    var page: ServerPage? by mutableStateOf(null)
        private set

    private var screen by mutableStateOf(Screen.PAGE)

    /** An address of a server the user tapped, waiting for a second word because others can read what is sent there. */
    private var risky: Pair<Server, ServerOrigin>? by mutableStateOf(null)

    /** The page whose question about a second record got an answer that could not be stored. It is asked again with the next page. */
    private var unanswered: ServerPage? by mutableStateOf(null)

    private var opening: Job? = null
    private val picker = FilePicker(this)
    private val scanner = registerForActivityResult(ScanContract(), ::scanned)
    private val adding = AddServer(lifecycleScope, known = { app.servers.current().at(it) != null }, connect = ::connect)
    private val notifications = NotificationSettings(this)
    private var network: NetworkWatch? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // The page or the screen behind the buttons has its own color there; the system would lay a light or dark strip over it.
        window.isNavigationBarContrastEnforced = false
        val outdated = WebViewVersion.tooOld(this)
        if (outdated != null) {
            setContent { Root { OutdatedWebViewScreen(outdated) } }
            return
        }
        setContent { Root { Content() } }
        app.scope.launch { app.forgetStrayTickets() }
        network = NetworkWatch(this) { page?.networkChanged() }.also { it.start() }
        val link = if (savedInstanceState == null) take(intent) else null
        savedInstanceState?.let(::restore)
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                // Also when Android ended the service meanwhile: it may be started only while the app is on screen.
                app.servers.book.map { book -> book.servers.any { it.watched } }.distinctUntilChanged().filter { it }.collect { NotificationService.start(this@MainActivity) }
            }
        }
        lifecycleScope.launch {
            if (link != null && follow(link)) return@launch
            val book = app.servers.current()
            val server = book.lastServer
            when {
                page != null || screen != Screen.PAGE -> Unit
                server != null -> open(server, server.current, savedInstanceState?.session())
                else -> screen = if (book.servers.isEmpty()) Screen.ADD else Screen.SERVERS
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // Without a page there is nothing to do with it: the phone's WebView is too old.
        if (network == null) return
        take(intent)?.let { lifecycleScope.launch { follow(it) } }
    }

    override fun onStart() {
        super.onStart()
        page?.start()
    }

    override fun onResume() {
        super.onResume()
        notifications.refresh()
    }

    override fun onStop() {
        page?.stop()
        super.onStop()
    }

    override fun onDestroy() {
        network?.stop()
        picker.cancel()
        closePage()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STATE_SCREEN, screen.name)
        outState.putString(STATE_ADDRESS, adding.address)
        page?.session?.let { outState.putStringArray(STATE_SESSION, arrayOf(it.machineId, it.sessionId)) }
    }

    private fun restore(state: Bundle) {
        screen = Screen.valueOf(checkNotNull(state.getString(STATE_SCREEN)))
        adding.type(state.getString(STATE_ADDRESS).orEmpty())
    }

    private fun Bundle.session(): SessionRef? = getStringArray(STATE_SESSION)?.let { (machine, session) -> SessionRef(machine, session) }

    /**
     * What the app was opened for. Any app or web page can send these: a `hare://add?url=…` link only fills in the form,
     * and what is shared waits in the page until the user picks a session. Returns a link to a session, which takes a look
     * at the stored servers first.
     */
    private fun take(intent: Intent): OpenLink? {
        // Opened from the list of recent apps: Android sends the last intent again, but it has been dealt with.
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                val address = intent.dataString.orEmpty()
                OpenLink.parse(address)?.let { return it }
                adding.fill(AddressInput.fromLink(address))
                screen = Screen.ADD
            }
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> takeShare(intent)
            ACTION_NOTIFICATIONS -> screen = Screen.NOTIFICATIONS
        }
        return null
    }

    /** False when the link names a server this phone does not have. */
    private suspend fun follow(link: OpenLink): Boolean {
        val server = app.servers.current().named(link)
        if (server == null) {
            Toast.makeText(this, R.string.link_unknown_server, Toast.LENGTH_LONG).show()
            return false
        }
        val current = page
        if (current != null && current.server.id == server.id) {
            link.session?.let(current::goTo)
        } else {
            open(server, server.current, link.session)
        }
        // Only this app's own notifications name a record; other links name the relay. Without a ticket it is the one that
        // asks to sign in, and what waited comes back after that.
        if (link.server == server.id && app.tickets.has(server.id)) app.scope.launch { app.alerts.touched(server.id) { it.opened(link.session) } }
        screen = Screen.PAGE
        return true
    }

    /** The other app lets this one read its files only while the activity lives, so they are copied at once. */
    private fun takeShare(intent: Intent) {
        app.scope.launch {
            try {
                val shared = SharedIntent.of(app, intent) ?: throw IOException("nothing to share")
                app.shares.add(shared.texts, withContext(Dispatchers.IO) { shared.files(app) })
                page?.offerShares()
            } catch (tooLarge: ShareTooLarge) {
                Toast.makeText(app, R.string.share_too_large, Toast.LENGTH_LONG).show()
            } catch (unreadable: IOException) {
                Toast.makeText(app, R.string.share_failed, Toast.LENGTH_LONG).show()
            }
        }
        if (page != null) screen = Screen.PAGE
    }

    private fun scan() = scanner.launch(
        ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt(getString(R.string.scan_prompt)).setBeepEnabled(false)
            .setOrientationLocked(false).addExtra(Intents.Scan.SHOW_MISSING_CAMERA_PERMISSION_DIALOG, false),
    )

    private fun scanned(result: ScanIntentResult) {
        val text: String? = result.contents
        when {
            text != null -> adding.fill(AddressInput.fromCode(text))
            result.originalIntent?.hasExtra(Intents.Scan.MISSING_CAMERA_PERMISSION) == true -> adding.cameraNotAllowed()
        }
    }

    private fun connect(origin: ServerOrigin) {
        lifecycleScope.launch { open(app.servers.current().at(origin) ?: Server.at(origin), origin, null) }
    }

    private fun open(server: Server, origin: ServerOrigin, session: SessionRef?) {
        opening?.cancel()
        opening = lifecycleScope.launch {
            val signedIn = app.tickets.has(server.id)
            closePage()
            page = ServerPage(this@MainActivity, app, server, origin, signedIn, session, host = this@MainActivity).also {
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) it.start()
                it.load()
            }
            screen = Screen.PAGE
        }
    }

    private fun closePage(): Job? {
        val closing = page?.close()
        page = null
        return closing
    }

    override fun switchServer() {
        screen = Screen.SERVERS
    }

    override fun useEntry(server: Server, origin: ServerOrigin) = open(server, origin, page?.takeIf { it.server.id == server.id }?.lastSession)

    override fun keep(server: Server, origin: ServerOrigin) {
        app.scope.launch { app.store { app.servers.opened(server, origin) } }
    }

    override fun choose(server: Server, origin: ServerOrigin) {
        val open = page
        when {
            open != null && open.server.id == server.id && open.origin == origin -> screen = Screen.PAGE
            origin.readableOnTheWay && origin !in server.origins -> risky = server to origin
            else -> useEntry(server, origin)
        }
    }

    /** The user said that [other] is the server of the open page at another address. */
    private fun join(server: Server, other: Server) = answer {
        app.servers.join(server.id, other.id) { app.alerts.move(other.id, server.id) }
        // Not before: if the joined record cannot be written, the other server stays, and so must its sign-in.
        app.forgetStrayTickets()
    }

    /** Stores the answer about a second record. Nothing else can be done while the question is up, so it goes in any case. */
    private fun answer(change: suspend () -> Unit) {
        val asked = page
        app.scope.launch { if (!app.store(change)) unanswered = asked }
    }

    override fun rename(server: Server, label: String) {
        app.scope.launch { app.store { app.servers.rename(server.id, label) } }
    }

    override fun remove(server: Server) {
        lifecycleScope.launch {
            // What its page sent before is stored first, or it would come back after the removal.
            if (page?.server?.id == server.id) closePage()?.join()
            app.store {
                app.tickets.forget(listOf(server.id))
                app.notices.clear(server.id)
                if (app.servers.remove(server.id).servers.isEmpty()) {
                    WebStorage.getInstance().deleteAllData()
                    CookieManager.getInstance().removeAllCookies(null)
                    screen = Screen.ADD
                }
            }
        }
    }

    override fun add() {
        adding.fill("")
        screen = Screen.ADD
    }

    override fun openServers() = switchServer()

    override fun openNotifications() {
        screen = Screen.NOTIFICATIONS
    }

    override fun openOutside(address: String) = openLink(address)

    override fun chooseFiles(request: FileChooserParams, chosen: ValueCallback<Array<Uri>>) = picker.ask(request, chosen)

    /** A redirect to an address the user agreed to before is followed, but never from https to http. */
    override fun follow(page: ServerPage, to: ServerOrigin): Boolean {
        val known = to in page.server.origins && (to.secure || !page.origin.secure)
        if (known) open(page.server, to, page.lastSession)
        return known
    }

    @Composable
    private fun Root(content: @Composable () -> Unit) = HareTheme {
        Surface(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }, content = content)
    }

    @Composable
    private fun Content() {
        val book = app.servers.book.collectAsState(null).value ?: return
        val open = page
        when (screen) {
            Screen.PAGE -> {
                BackHandler(enabled = open?.handlesBack == true) { open?.back() }
                if (open != null) ServerPageScreen(open, book[open.server.id], actions = this)
            }
            Screen.SERVERS -> {
                BackHandler(enabled = open != null) { screen = Screen.PAGE }
                ServersScreen(book, open?.server?.id, actions = this)
            }
            Screen.NOTIFICATIONS -> {
                BackHandler { screen = if (open != null) Screen.PAGE else Screen.SERVERS }
                NotificationsScreen(book, app.links.collectAsState().value, app.alerts.records.collectAsState(emptyMap()).value, notifications)
            }
            Screen.ADD -> {
                BackHandler(enabled = open != null || book.servers.isNotEmpty()) {
                    adding.cancel()
                    screen = if (open != null) Screen.PAGE else Screen.SERVERS
                }
                AddServerScreen(adding, scan = ::scan.takeIf { packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) })
            }
        }
        risky?.let { (server, origin) ->
            ConfirmDialog(
                title = stringResource(R.string.confirm_title, origin.text),
                action = stringResource(R.string.confirm_action),
                onConfirm = {
                    risky = null
                    useEntry(server, origin)
                },
                onDismiss = { risky = null },
            ) { OriginWarnings(origin, moved = false) }
        }
        val shown = open?.takeIf { it != unanswered && screen == Screen.PAGE && it.signedIn && it.phase == ServerPage.Phase.Shown }?.let { book[it.server.id] }
        shown?.let { book.twinOf(it.id) }?.let { twin ->
            JoinDialog(shown, twin, onJoin = { join(shown, twin) }, onKeepApart = { answer { app.servers.keepApart(shown.id, twin.id) } })
        }
        if (picker.sources.isNotEmpty()) SourceDialog(picker)
        SystemBars(open, dark = pageColors(open)?.dark ?: isSystemInDarkTheme())
    }

    /** The page's own colors, when the page reaches up to the status bar. */
    private fun pageColors(open: ServerPage?): Appearance? =
        open?.takeIf { screen == Screen.PAGE && it.phase == ServerPage.Phase.Shown && !it.needsBar }?.appearance

    /** Light icons on a dark page and the other way round; the page has its own theme, apart from the phone's. */
    @Composable
    private fun SystemBars(open: ServerPage?, dark: Boolean) {
        val full = open?.takeIf { screen == Screen.PAGE && it.fillsScreen }
        // The page is in use: its own header takes the row of the camera. A swipe from the top shows the bar for a moment.
        val hidden = full != null && !full.needsBar
        val darkBelow = if (full == null) dark else full.showsTerminal || full.appearance?.dark ?: dark
        SideEffect {
            with(WindowCompat.getInsetsController(window, window.decorView)) {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !darkBelow
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                if (hidden) hide(WindowInsetsCompat.Type.statusBars()) else show(WindowInsetsCompat.Type.statusBars())
            }
        }
    }

    companion object {
        /** Opens the notification screen. */
        const val ACTION_NOTIFICATIONS = "hare.android.NOTIFICATIONS"
        private const val STATE_SCREEN = "screen"
        private const val STATE_ADDRESS = "address"
        private const val STATE_SESSION = "session"
    }
}

@Composable
private fun SourceDialog(picker: FilePicker) {
    AlertDialog(
        onDismissRequest = picker::cancel,
        title = { Text(stringResource(R.string.pick_title)) },
        text = {
            Column {
                for (source in picker.sources) {
                    TextButton(onClick = { picker.pick(source) }) {
                        Text(
                            stringResource(
                                when (source) {
                                    FilePicker.Source.CAMERA -> R.string.pick_camera
                                    FilePicker.Source.PHOTOS -> R.string.pick_photos
                                    FilePicker.Source.FILES -> R.string.pick_files
                                },
                            ),
                        )
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = picker::cancel) { Text(stringResource(R.string.cancel)) } },
    )
}
