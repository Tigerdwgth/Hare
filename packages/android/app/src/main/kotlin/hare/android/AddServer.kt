package hare.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** Adding a server: an address typed, scanned or taken from a link, then a look at who answers, then the user's word. */
class AddServer(
    private val scope: CoroutineScope,
    /** The user has agreed to this address before. */
    private val known: suspend (ServerOrigin) -> Boolean,
    private val connect: (ServerOrigin) -> Unit,
) {
    sealed interface Step {
        data object Typing : Step

        /** What was typed is not an address. */
        data object Invalid : Step

        /** The code or link does not hold an address. */
        data object NoAddress : Step

        data object CameraNotAllowed : Step

        data object Trying : Step

        /** Asks before it goes on: the address leads to another one, or others can read what is sent there. */
        data class Confirm(val origin: ServerOrigin, val moved: Boolean) : Step

        data class Failed(val outcome: RelayProbe.Outcome) : Step
    }

    var address: String by mutableStateOf("")
        private set
    var step: Step by mutableStateOf(Step.Typing)
        private set

    private val probe = RelayProbe()
    private var trying: Job? = null

    fun type(text: String) {
        address = text
        step = Step.Typing
    }

    /** Fills in what a code or link holds. Nothing is opened before the user taps Connect. */
    fun fill(text: String?) {
        cancel()
        if (text == null) step = Step.NoAddress else type(text)
    }

    fun cameraNotAllowed() {
        step = Step.CameraNotAllowed
    }

    fun submit() {
        val candidates = AddressInput.candidates(address)
        if (candidates.isEmpty()) {
            step = Step.Invalid
            return
        }
        step = Step.Trying
        trying?.cancel()
        trying = scope.launch {
            val outcome = probe.find(candidates)
            if (outcome !is RelayProbe.Outcome.Found) {
                step = Step.Failed(outcome)
                return@launch
            }
            val moved = outcome.origin !in candidates
            if ((moved || outcome.origin.readableOnTheWay) && !known(outcome.origin)) step = Step.Confirm(outcome.origin, moved) else accept(outcome.origin)
        }
    }

    fun accept(origin: ServerOrigin) {
        type("")
        connect(origin)
    }

    /** Back to the form, with the address still in it. */
    fun cancel() {
        trying?.cancel()
        step = Step.Typing
    }
}
