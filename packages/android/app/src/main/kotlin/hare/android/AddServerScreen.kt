package hare.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

/** @param scan null on a phone without a camera */
@Composable
fun AddServerScreen(adding: AddServer, scan: (() -> Unit)?) {
    when (val step = adding.step) {
        is AddServer.Step.Confirm -> MessageScreen(stringResource(R.string.confirm_title, step.origin.text)) {
            OriginWarnings(step.origin, step.moved)
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Button(onClick = { adding.accept(step.origin) }, modifier = Modifier.testTag("confirm")) { Text(stringResource(R.string.confirm_action)) }
                TextButton(onClick = adding::cancel) { Text(stringResource(R.string.cancel)) }
            }
        }
        else -> MessageScreen(stringResource(R.string.add_title)) { AddressForm(adding, step, scan) }
    }
}

@Composable
private fun AddressForm(adding: AddServer, step: AddServer.Step, scan: (() -> Unit)?) {
    val trying = step == AddServer.Step.Trying
    val problem = problem(step)
    OutlinedTextField(
        value = adding.address,
        onValueChange = adding::type,
        modifier = Modifier.fillMaxWidth().testTag("server-address"),
        enabled = !trying,
        label = { Text(stringResource(R.string.add_address)) },
        placeholder = { Text(stringResource(R.string.address_example)) },
        supportingText = { Text(problem ?: stringResource(R.string.add_hint)) },
        isError = problem != null,
        singleLine = true,
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
        keyboardActions = KeyboardActions(onGo = { adding.submit() }),
    )
    if (step is AddServer.Step.Failed) Failure(step.outcome)
    Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
        if (trying) {
            CircularProgressIndicator()
            TextButton(onClick = adding::cancel) { Text(stringResource(R.string.cancel)) }
        } else {
            Button(onClick = adding::submit, enabled = adding.address.isNotBlank(), modifier = Modifier.testTag("connect")) {
                Text(stringResource(R.string.add_action))
            }
            if (scan != null) OutlinedButton(onClick = scan, modifier = Modifier.testTag("scan")) { Text(stringResource(R.string.add_scan)) }
        }
    }
}

@Composable
private fun problem(step: AddServer.Step): String? = when (step) {
    AddServer.Step.Invalid -> stringResource(R.string.add_invalid, stringResource(R.string.address_example))
    AddServer.Step.NoAddress -> stringResource(R.string.add_no_address)
    AddServer.Step.CameraNotAllowed -> stringResource(R.string.camera_not_allowed)
    else -> null
}

@Composable
private fun Failure(outcome: RelayProbe.Outcome) {
    when (outcome) {
        is RelayProbe.Outcome.BadCertificate -> Text(stringResource(R.string.certificate_not_trusted), color = MaterialTheme.colorScheme.error)
        is RelayProbe.Outcome.Unreachable -> {
            Text(stringResource(R.string.add_unreachable, outcome.reason), color = MaterialTheme.colorScheme.error)
            Text(stringResource(R.string.unreachable_hint))
        }
        is RelayProbe.Outcome.Found -> Unit
    }
}
