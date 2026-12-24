package hare.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView

interface ServerPageActions {
    fun switchServer()

    /** Another address of the server, tapped in a list. */
    fun choose(server: Server, origin: ServerOrigin)

    /** Goes on with the server at an address the user has agreed to. */
    fun useEntry(server: Server, origin: ServerOrigin)

    /** Keeps a server that does not know the app. */
    fun keep(server: Server, origin: ServerOrigin)
}

/** @param saved the server's record; null until the page has said hello or the user kept the server anyway */
@Composable
fun ServerPageScreen(page: ServerPage, saved: Server?, actions: ServerPageActions) {
    val server = saved ?: page.server
    DisposableEffect(page) {
        page.uncover()
        onDispose { page.cover() }
    }
    when (val phase = page.phase) {
        is ServerPage.Phase.Failed -> MessageScreen(stringResource(R.string.page_failed, page.origin.text)) {
            Text(phase.reason)
            if (!phase.refused) Text(stringResource(R.string.unreachable_hint))
            Button(onClick = page::load, modifier = Modifier.testTag("retry")) { Text(stringResource(R.string.page_retry)) }
            for (origin in server.othersThan(page.origin)) {
                OutlinedButton(onClick = { actions.choose(server, origin) }, modifier = Modifier.testTag("entry")) {
                    Text(stringResource(R.string.server_use_entry, origin.text))
                }
            }
            SwitchServerButton(actions)
        }
        is ServerPage.Phase.Moved -> MessageScreen(stringResource(R.string.confirm_title, phase.to.text)) {
            OriginWarnings(phase.to, moved = true, signedIn = page.signedIn)
            Button(onClick = { actions.useEntry(server, phase.to) }, modifier = Modifier.testTag("confirm")) { Text(stringResource(R.string.confirm_action)) }
            SwitchServerButton(actions)
        }
        ServerPage.Phase.Crashed -> MessageScreen(stringResource(R.string.page_crashed)) {
            Text(stringResource(R.string.page_crashed_hint))
            Button(onClick = page::load, modifier = Modifier.testTag("retry")) { Text(stringResource(R.string.page_retry)) }
            SwitchServerButton(actions)
        }
        else -> if (page.silent && saved == null) {
            MessageScreen(stringResource(R.string.silent_title, page.origin.text)) {
                Text(stringResource(R.string.silent_hint))
                Button(onClick = { actions.keep(server, page.origin) }, modifier = Modifier.testTag("keep")) { Text(stringResource(R.string.silent_continue)) }
                SwitchServerButton(actions)
            }
        } else {
            WebPage(page, server, actions)
        }
    }
}

@Composable
private fun WebPage(page: ServerPage, server: Server, actions: ServerPageActions) {
    val loading = page.phase == ServerPage.Phase.Loading
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Column(Modifier.fillMaxSize()) {
            if (page.needsBar) SwitchBar(server, actions)
            key(page) { AndroidView(factory = { page.container }, modifier = Modifier.fillMaxWidth().weight(1f)) }
        }
        // An address nobody answers on takes a minute to fail, so there is a way out meanwhile.
        if (loading) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(24.dp)) {
                CircularProgressIndicator()
                SwitchServerButton(actions)
            }
        }
    }
    page.question?.let { QuestionDialog(it, onAccept = page::answerQuestion, onCancel = page::dismissQuestion) }
}

/** The page offers "switch server" only to people who are signed in, and an old relay's page never does. */
@Composable
private fun SwitchBar(server: Server, actions: ServerPageActions) {
    Row(
        Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)).padding(start = 16.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(server.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        SwitchServerButton(actions)
    }
}

@Composable
private fun SwitchServerButton(actions: ServerPageActions) {
    TextButton(onClick = actions::switchServer, modifier = Modifier.testTag("switch-server")) { Text(stringResource(R.string.page_switch)) }
}

@Composable
fun OutdatedWebViewScreen(version: String) {
    MessageScreen(stringResource(R.string.webview_outdated)) {
        Text(stringResource(R.string.webview_outdated_hint, WebViewVersion.MINIMUM, version))
    }
}
