package hare.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

interface ServersActions {
    /** Opens [server] at [origin], or goes back to its page when that is the open one. */
    fun choose(server: Server, origin: ServerOrigin)
    fun rename(server: Server, label: String)
    fun remove(server: Server)
    fun add()
    fun openNotifications()
}

@Composable
fun ServersScreen(book: ServerBook, openId: String?, actions: ServersActions) {
    var renaming by remember { mutableStateOf<Server?>(null) }
    var removing by remember { mutableStateOf<Server?>(null) }
    MessageScreen(stringResource(R.string.servers_title)) {
        for (server in book.servers) {
            ServerCard(server, open = server.id == openId, actions, onRename = { renaming = server }, onRemove = { removing = server })
        }
        Button(onClick = actions::add, modifier = Modifier.testTag("add-server")) { Text(stringResource(R.string.add_title)) }
        OutlinedButton(onClick = actions::openNotifications, modifier = Modifier.testTag("notifications")) { Text(stringResource(R.string.notifications_title)) }
    }
    renaming?.let { server ->
        RenameDialog(server, onDismiss = { renaming = null }) {
            renaming = null
            actions.rename(server, it)
        }
    }
    removing?.let { server ->
        ConfirmDialog(
            title = stringResource(R.string.server_remove_title, server.name),
            action = stringResource(R.string.server_remove),
            onConfirm = {
                removing = null
                actions.remove(server)
            },
            onDismiss = { removing = null },
        ) {
            // Without the bridge the page keeps the sign-in in its own storage, which cannot be cleared for one server alone.
            Text(stringResource(if (server.username == null) R.string.server_remove_hint_page else R.string.server_remove_hint))
        }
    }
}

@Composable
private fun ServerCard(server: Server, open: Boolean, actions: ServersActions, onRename: () -> Unit, onRemove: () -> Unit) {
    OutlinedCard(Modifier.fillMaxWidth()) {
        Column(Modifier.fillMaxWidth().clickable { actions.choose(server, server.current) }.testTag("server").padding(16.dp)) {
            Text(server.name, style = MaterialTheme.typography.titleMedium)
            server.username?.let { Text(it) }
            Text(server.current.text, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (open) Text(stringResource(R.string.server_open), color = MaterialTheme.colorScheme.primary)
        }
        Column(Modifier.padding(horizontal = 8.dp)) {
            for (origin in server.othersThan(server.current)) {
                TextButton(onClick = { actions.choose(server, origin) }) { Text(stringResource(R.string.server_use_entry, origin.text)) }
            }
            Row {
                TextButton(onClick = onRename) { Text(stringResource(R.string.server_rename)) }
                TextButton(onClick = onRemove) { Text(stringResource(R.string.server_remove)) }
            }
        }
    }
}

@Composable
private fun RenameDialog(server: Server, onDismiss: () -> Unit, onRename: (String) -> Unit) {
    var label by remember { mutableStateOf(server.label.orEmpty()) }
    ConfirmDialog(stringResource(R.string.server_rename), stringResource(R.string.save), onConfirm = { onRename(label) }, onDismiss = onDismiss) {
        OutlinedTextField(
            value = label,
            onValueChange = { label = it },
            modifier = Modifier.testTag("server-label"),
            placeholder = { Text(server.current.name) },
            singleLine = true,
        )
    }
}
