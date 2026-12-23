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

/** Why the app asks before it uses [origin]. */
@Composable
fun OriginWarnings(origin: ServerOrigin, moved: Boolean) {
    if (moved) Text(stringResource(R.string.origin_moved, origin.text))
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
