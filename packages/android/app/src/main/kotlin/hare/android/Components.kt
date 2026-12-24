package hare.android

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
fun HareTheme(content: @Composable () -> Unit) {
    val colors = if (isSystemInDarkTheme()) darkColorScheme(primary = Color(0xFFFFAB7D)) else lightColorScheme(primary = Color(0xFFCA4D25))
    MaterialTheme(colorScheme = colors, content = content)
}

/** A native screen: a title and what belongs to it, clear of the system bars and the keyboard. */
@Composable
fun MessageScreen(title: String, content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 480.dp).verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(title, style = MaterialTheme.typography.headlineSmall)
            content()
        }
    }
}

/**
 * Why the app asks before it uses [origin].
 * @param signedIn the app holds a sign-in for this server and gives it to the page at [origin]
 */
@Composable
fun OriginWarnings(origin: ServerOrigin, moved: Boolean, signedIn: Boolean = false) {
    if (moved) Text(stringResource(if (signedIn) R.string.origin_moved_signed_in else R.string.origin_moved, origin.text))
    if (origin.readableOnTheWay) Text(stringResource(R.string.origin_plain, origin.text), color = MaterialTheme.colorScheme.error)
}

@Composable
fun ConfirmDialog(title: String, action: String, onConfirm: () -> Unit, onDismiss: () -> Unit, text: @Composable () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        // A dialog is a window of its own and does not take this over from the screen behind it.
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text(title) },
        text = text,
        confirmButton = { TextButton(onClick = onConfirm, modifier = Modifier.testTag("confirm")) { Text(action) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

/** [server] claims to be [known]. Any server can, so both are shown with all their addresses, and only the user can say yes. */
@Composable
fun JoinDialog(server: Server, known: Server, onJoin: () -> Unit, onKeepApart: () -> Unit) {
    AlertDialog(
        // Not by a touch beside it: the answer lasts.
        onDismissRequest = {},
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text(stringResource(R.string.join_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.join_claim))
                Addresses(server)
                Text(stringResource(R.string.join_other))
                Addresses(known)
                Text(stringResource(R.string.join_hint))
            }
        },
        confirmButton = { TextButton(onClick = onJoin, modifier = Modifier.testTag("join")) { Text(stringResource(R.string.join_action)) } },
        dismissButton = { TextButton(onClick = onKeepApart, modifier = Modifier.testTag("keep-apart")) { Text(stringResource(R.string.join_keep_apart)) } },
    )
}

@Composable
private fun Addresses(server: Server) = server.origins.forEach { Text(it.text, fontWeight = FontWeight.Bold) }
