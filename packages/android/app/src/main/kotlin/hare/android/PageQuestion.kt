package hare.android

import android.webkit.JsPromptResult
import android.webkit.JsResult
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp

/** An alert(), confirm() or prompt() of a page, which stands still until [result] has the answer. */
class PageQuestion(
    val kind: Kind,
    /** The address of the page that asks, when it is not the server's own page. */
    val from: String?,
    val message: String,
    /** The answer a prompt() starts with. */
    val suggestion: String,
    private val result: JsResult,
) {
    enum class Kind { ALERT, CONFIRM, PROMPT }

    /** @param text what the user entered; only a prompt() has a use for it */
    fun accept(text: String) = if (result is JsPromptResult) result.confirm(text) else result.confirm()

    fun cancel() = result.cancel()
}

@Composable
fun QuestionDialog(question: PageQuestion, onAccept: (String) -> Unit, onCancel: () -> Unit) {
    var text by remember(question) { mutableStateOf(question.suggestion) }
    AlertDialog(
        onDismissRequest = onCancel,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = question.from?.let { address -> @Composable { Text(address) } },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Text(question.message)
                if (question.kind == PageQuestion.Kind.PROMPT) OutlinedTextField(text, { text = it }, singleLine = true)
            }
        },
        confirmButton = { TextButton(onClick = { onAccept(text) }, modifier = Modifier.testTag("accept")) { Text(stringResource(R.string.ok)) } },
        dismissButton = {
            if (question.kind != PageQuestion.Kind.ALERT) {
                TextButton(onClick = onCancel, modifier = Modifier.testTag("cancel")) { Text(stringResource(R.string.cancel)) }
            }
        },
    )
}
