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

    private fun upright(keyboard: Int = 0) = WindowInsetsCompat.Builder()
        .setInsets(Type.displayCutout(), Insets.of(0, 144, 0, 0))
        .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, 60))
        .setInsets(Type.ime(), Insets.of(0, 0, 0, keyboard))
        .setDisplayCutout(DisplayCutoutCompat(Insets.of(0, 144, 0, 0), nothing, Rect(566, 0, 634, 144), nothing, nothing, Insets.NONE))
        .build()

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
        val turned = WindowInsetsCompat.Builder()
            .setInsets(Type.displayCutout(), Insets.of(144, 0, 0, 0))
            .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, 60))
            .setDisplayCutout(DisplayCutoutCompat(Insets.of(144, 0, 0, 0), Rect(0, 566, 144, 634), nothing, nothing, nothing, Insets.NONE))
            .build()
        assertEquals(Edges(top = 0, right = 0, bottom = 20, left = 48), Edges.of(turned, 3f))
    }
}
