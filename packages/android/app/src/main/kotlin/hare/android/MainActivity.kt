package hare.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    /** The relay page on screen; null while the address is being asked for. */
    var page: ServerPage? by mutableStateOf(null)
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val outdated = WebViewVersion.tooOld(this)
        setContent {
            val colors = if (isSystemInDarkTheme()) darkColorScheme(primary = Color(0xFFFFAB7D)) else lightColorScheme(primary = Color(0xFFCA4D25))
            MaterialTheme(colorScheme = colors) {
                Surface(Modifier.semantics { testTagsAsResourceId = true }) {
                    val page = page
                    when {
                        outdated != null -> OutdatedWebViewScreen(outdated)
                        page != null -> ServerPageScreen(page, changeServer = ::closePage)
                        else -> ConnectScreen(savedAddress.data, connect = ::connect)
                    }
                }
            }
        }
    }

    override fun onDestroy() {
        closePage()
        super.onDestroy()
    }

    private fun connect(origin: ServerOrigin) {
        lifecycleScope.launch { savedAddress.updateData { SavedAddress(origin.text) } }
        page = ServerPage(this, origin).also { it.load() }
    }

    private fun closePage() {
        page?.close()
        page = null
    }
}
