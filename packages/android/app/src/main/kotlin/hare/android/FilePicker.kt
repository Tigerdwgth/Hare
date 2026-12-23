package hare.android

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.pm.PackageManager
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenDocument
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.TakePicture
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.TimeUnit

/** Answers the page's file field: a new photo, the system's photo picker, or any file when the field takes more than pictures. */
class FilePicker(private val activity: ComponentActivity) {
    enum class Source { CAMERA, PHOTOS, FILES }

    /** The places the user can choose from now; empty when the page is not asking. */
    var sources: List<Source> by mutableStateOf(emptyList())
        private set

    private var chosen: ValueCallback<Array<Uri>>? = null
    private var several = false
    private var types = emptyArray<String>()
    private var photo: Uri? = null

    private val onePhoto = activity.registerForActivityResult(PickVisualMedia()) { answer(listOfNotNull(it)) }
    private val photos = activity.registerForActivityResult(PickMultipleVisualMedia()) { answer(it) }
    private val oneFile = activity.registerForActivityResult(OpenDocument()) { answer(listOfNotNull(it)) }
    private val files = activity.registerForActivityResult(OpenMultipleDocuments()) { answer(it) }
    private val camera = activity.registerForActivityResult(TakePicture()) { taken -> answer(listOfNotNull(photo.takeIf { taken })) }
    private val permission = activity.registerForActivityResult(RequestPermission()) { granted ->
        if (granted) takePhoto() else giveUp(R.string.camera_not_allowed)
    }

    fun ask(request: FileChooserParams, chosen: ValueCallback<Array<Uri>>) {
        answer(emptyList())
        this.chosen = chosen
        several = request.mode == FileChooserParams.MODE_OPEN_MULTIPLE
        types = mimeTypes(request.acceptTypes)
        val pictures = types.all { it.startsWith("image/") } && types.isNotEmpty()
        sources = buildList {
            if (activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) add(Source.CAMERA)
            add(Source.PHOTOS)
            if (!pictures) add(Source.FILES)
        }
    }

    fun pick(source: Source) {
        sources = emptyList()
        when (source) {
            // The QR scanner declares the camera permission, and then taking a photo with the camera app needs it too.
            Source.CAMERA -> permission.launch(Manifest.permission.CAMERA)
            Source.PHOTOS -> PickVisualMediaRequest(PickVisualMedia.ImageOnly).let { if (several) photos.launch(it) else onePhoto.launch(it) }
            Source.FILES -> types.ifEmpty { arrayOf("*/*") }.let { if (several) files.launch(it) else oneFile.launch(it) }
        }
    }

    /** The page waits for exactly one answer; an empty one means the user changed their mind. */
    fun cancel() = answer(emptyList())

    private fun answer(uris: List<Uri>) {
        sources = emptyList()
        chosen?.onReceiveValue(uris.toTypedArray().ifEmpty { null })
        chosen = null
    }

    private fun takePhoto() {
        val directory = File(activity.cacheDir, "camera").apply { mkdirs() }
        // The page reads a photo some time after it was chosen, so only old ones go.
        directory.listFiles().orEmpty()
            .filter { it.lastModified() < System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1) }
            .forEach(File::delete)
        val target = FileProvider.getUriForFile(activity, "${activity.packageName}.files", File(directory, "photo-${System.currentTimeMillis()}.jpg"))
        photo = target
        try {
            camera.launch(target)
        } catch (noCameraApp: ActivityNotFoundException) {
            giveUp(R.string.no_camera_app)
        }
    }

    private fun giveUp(why: Int) {
        Toast.makeText(activity, why, Toast.LENGTH_LONG).show()
        cancel()
    }

    private companion object {
        /** The field's `accept` list as MIME types. It may hold file extensions, or one empty entry for "anything". */
        fun mimeTypes(accept: Array<String>): Array<String> = accept.map(String::trim).filter(String::isNotEmpty)
            .mapNotNull { if (it.startsWith(".")) MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.drop(1).lowercase()) else it }
            .distinct().toTypedArray()
    }
}
