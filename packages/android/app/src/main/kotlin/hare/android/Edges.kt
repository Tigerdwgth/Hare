package hare.android

import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import kotlinx.serialization.Serializable
import kotlin.math.ceil
import kotlin.math.floor

/** How far a page that fills the screen has to keep its content away from the edges, in CSS pixels. */
@Serializable
data class Edges(val top: Int, val right: Int, val bottom: Int, val left: Int, val hole: Hole? = null) {
    /** The camera in the top edge: the page may put something beside it. */
    @Serializable
    data class Hole(val left: Int, val right: Int)

    companion object {
        /** The app itself makes room for the keyboard, so nothing is left to avoid at the bottom while it is open. */
        fun of(insets: WindowInsetsCompat, density: Float): Edges {
            val bars = insets.getInsets(Type.systemBars() or Type.displayCutout())
            val camera = insets.displayCutout?.boundingRects?.firstOrNull { it.top == 0 && bars.top > 0 && it.bottom <= bars.top }
            fun up(pixels: Int) = ceil(pixels / density).toInt()
            return Edges(
                top = up(bars.top),
                right = up(bars.right),
                bottom = if (insets.getInsets(Type.ime()).bottom > 0) 0 else up(bars.bottom),
                left = up(bars.left),
                hole = camera?.let { Hole(left = floor(it.left / density).toInt(), right = up(it.right)) },
            )
        }

        /** The room the app makes around the page: all of it, or only the keyboard's when the page [fills] the screen. */
        fun padding(insets: WindowInsetsCompat, fills: Boolean): Insets {
            val keyboard = insets.getInsets(Type.ime())
            return if (fills) keyboard else Insets.max(keyboard, insets.getInsets(Type.systemBars() or Type.displayCutout()))
        }
    }
}
