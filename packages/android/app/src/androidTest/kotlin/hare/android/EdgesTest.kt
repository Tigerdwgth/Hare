package hare.android

import android.graphics.Rect
import androidx.core.graphics.Insets
import androidx.core.view.DisplayCutoutCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import org.junit.Assert.assertEquals
import org.junit.Test

/** The numbers of a phone with a camera in the middle of the top edge and three pixels to a CSS pixel. */
class EdgesTest {
    private val nothing = Rect()

    /** Before Android 11 the keyboard and the bars are one number, so every kind has to be given. */
    private fun insets(cutout: Insets, camera: DisplayCutoutCompat, keyboard: Int = 0) = WindowInsetsCompat.Builder()
        .setInsets(Type.displayCutout(), cutout)
        .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, 60))
        .setInsets(Type.ime(), Insets.of(0, 0, 0, keyboard))
        .setDisplayCutout(camera)
        .build()

    private fun upright(keyboard: Int = 0): WindowInsetsCompat {
        val top = Insets.of(0, 144, 0, 0)
        return insets(top, DisplayCutoutCompat(top, nothing, Rect(566, 0, 634, 144), nothing, nothing, Insets.NONE), keyboard)
    }

    @Test
    fun theCameraIsAHoleInTheTopEdge() {
        assertEquals(Edges(top = 48, right = 0, bottom = 20, left = 0, hole = Edges.Hole(188, 212)), Edges.of(upright(), 3f))
        assertEquals(Insets.NONE, Edges.padding(upright(), fills = true))
        assertEquals(Insets.of(0, 144, 0, 60), Edges.padding(upright(), fills = false))
    }

    @Test
    fun theAppMakesRoomForTheKeyboard() {
        assertEquals(0, Edges.of(upright(keyboard = 900), 3f).bottom)
        assertEquals(Insets.of(0, 0, 0, 900), Edges.padding(upright(keyboard = 900), fills = true))
        assertEquals(Insets.of(0, 144, 0, 900), Edges.padding(upright(keyboard = 900), fills = false))
    }

    @Test
    fun onItsSideThePhoneHasNoHoleAtTheTop() {
        val left = Insets.of(144, 0, 0, 0)
        val turned = insets(left, DisplayCutoutCompat(left, Rect(0, 566, 144, 634), nothing, nothing, nothing, Insets.NONE))
        assertEquals(Edges(top = 0, right = 0, bottom = 20, left = 48), Edges.of(turned, 3f))
    }
}
