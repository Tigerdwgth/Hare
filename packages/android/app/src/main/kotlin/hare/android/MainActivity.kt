package hare.android

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.WebStorage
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity(), ServerPage.Host, ServerPageActions, ServersActions {
    private enum class Screen { PAGE, SERVERS, ADD }

    private val app get() = application as HareApp

    /** The open server. It stays loaded while the native screens are in front. */
    var page: ServerPage? by mutableStateOf(null)
        private set

    private var screen by mutableStateOf(Screen.PAGE)

    /** An address of a server the user tapped, waiting for a second word because others can read what is sent there. */
    private var risky: Pair<Server, ServerOrigin>? by mutableStateOf(null)

    private var opening: Job? = null
    private val picker = FilePicker(this)
    private val scanner = registerForActivityResult(ScanContract(), ::scanned)
    private val adding = AddServer(lifecycleScope, known = { app.servers.current().at(it) != null }, connect = ::connect)
    private var network: NetworkWatch? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val outdated = WebViewVersion.tooOld(this)
        if (outdated != null) {
            setContent { Root { OutdatedWebViewScreen(outdated) } }
            return
        }
        setContent { Root { Content() } }
        network = NetworkWatch(this) { page?.networkChanged() }.also { it.start() }
        if (savedInstanceState == null) takeLink(intent) else restore(savedInstanceState)
        lifecycleScope.launch {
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
        takeLink(intent)
    }

    override fun onStart() {
        super.onStart()
        page?.start()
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

    /** `hare://add?url=…` only fills in the form. Any app or web page can send it. */
    private fun takeLink(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        adding.fill(intent.dataString?.let(AddressInput::fromLink))
        screen = Screen.ADD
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
            val signedIn = app.tickets.read(server.id) != null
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
        app.scope.launch { app.servers.opened(server, origin) }
    }

    override fun choose(server: Server, origin: ServerOrigin) {
        val open = page
        when {
            open != null && open.server.id == server.id && open.origin == origin -> screen = Screen.PAGE
            origin.readableOnTheWay && origin !in server.origins -> risky = server to origin
            else -> useEntry(server, origin)
        }
    }

    override fun rename(server: Server, label: String) {
        app.scope.launch { app.servers.rename(server.id, label) }
    }

    override fun remove(server: Server) {
        lifecycleScope.launch {
            // What its page sent before is stored first, or it would come back after the removal.
            if (page?.server?.id == server.id) closePage()?.join()
            app.tickets.forget(listOf(server.id))
            if (app.servers.remove(server.id).servers.isEmpty()) {
                WebStorage.getInstance().deleteAllData()
                CookieManager.getInstance().removeAllCookies(null)
                screen = Screen.ADD
            }
        }
    }

    override fun add() {
        adding.fill("")
        screen = Screen.ADD
    }

    override fun openServers() = switchServer()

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
        if (picker.sources.isNotEmpty()) SourceDialog(picker)
        SystemBars(dark = pageColors(open)?.dark ?: isSystemInDarkTheme())
    }

    /** The page's own colors, when the page reaches up to the status bar. */
    private fun pageColors(open: ServerPage?): Appearance? =
        open?.takeIf { screen == Screen.PAGE && it.phase == ServerPage.Phase.Shown && !it.needsBar }?.appearance

    /** Light icons on a dark page and the other way round; the page has its own theme, apart from the phone's. */
    @Composable
    private fun SystemBars(dark: Boolean) = SideEffect {
        with(WindowCompat.getInsetsController(window, window.decorView)) {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    private companion object {
        const val STATE_SCREEN = "screen"
        const val STATE_ADDRESS = "address"
        const val STATE_SESSION = "session"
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
