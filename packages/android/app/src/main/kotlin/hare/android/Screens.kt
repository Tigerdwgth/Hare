package hare.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** Asks for the relay address. The last one used is filled in. */
@Composable
fun ConnectScreen(saved: Flow<SavedAddress>, connect: (ServerOrigin) -> Unit) {
    var address by rememberSaveable { mutableStateOf("") }
    var invalid by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(saved) {
        val last = saved.first().origin
        if (address.isEmpty()) address = last
    }
    val submit = {
        val origin = ServerOrigin.parse(address)
        if (origin == null) invalid = true else connect(origin)
    }
    MessageScreen(stringResource(R.string.connect_title)) {
        OutlinedTextField(
            value = address,
            onValueChange = {
                address = it
                invalid = false
            },
            modifier = Modifier.fillMaxWidth().testTag("server-address"),
            label = { Text(stringResource(R.string.connect_address)) },
            placeholder = { Text(stringResource(R.string.address_example)) },
            supportingText = {
                Text(if (invalid) stringResource(R.string.connect_invalid, stringResource(R.string.address_example)) else stringResource(R.string.connect_hint))
            },
            isError = invalid,
            singleLine = true,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { submit() }),
        )
        Button(onClick = submit, enabled = address.isNotBlank(), modifier = Modifier.testTag("connect")) {
            Text(stringResource(R.string.connect_action))
        }
    }
}

/** The relay's page over the whole screen, or why it could not be opened. */
@Composable
fun ServerPageScreen(page: ServerPage, changeServer: () -> Unit) {
    when (val phase = page.phase) {
        is ServerPage.Phase.Failed -> MessageScreen(stringResource(R.string.page_failed, page.origin.text)) {
            Text(phase.reason)
            Text(stringResource(R.string.page_failed_hint))
            Button(onClick = page::load) { Text(stringResource(R.string.page_retry)) }
            TextButton(onClick = changeServer) { Text(stringResource(R.string.page_change)) }
        }
        else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            AndroidView(factory = { page.container }, modifier = Modifier.fillMaxSize())
            // An address nobody answers on takes a minute to fail, so there is a way back meanwhile.
            if (phase is ServerPage.Phase.Loading) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(24.dp)) {
                    CircularProgressIndicator()
                    TextButton(onClick = changeServer) { Text(stringResource(R.string.page_change)) }
                }
            }
        }
    }
}

@Composable
fun OutdatedWebViewScreen(version: String) {
    MessageScreen(stringResource(R.string.webview_outdated)) {
        Text(stringResource(R.string.webview_outdated_hint, WebViewVersion.MINIMUM, version))
    }
}

@Composable
private fun MessageScreen(title: String, content: @Composable ColumnScope.() -> Unit) {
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
