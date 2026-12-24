package hare.android

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.core.content.IntentCompat
import java.io.IOException

/** Text and files another app shares. Any app can send such an intent, so nothing in it is taken for granted. */
class SharedIntent private constructor(val texts: List<String>, private val files: List<Uri>, private val type: String?) {

    /** Asks the apps that own the files about them. They are other people's code: whatever they throw means "not readable". */
    fun files(context: Context): List<SharedFile> = files.map { uri ->
        try {
            describe(context.contentResolver, uri)
        } catch (error: RuntimeException) {
            throw IOException("the other app does not give the file", error)
        }
    }

    private fun describe(resolver: ContentResolver, uri: Uri): SharedFile {
        val mime = resolver.getType(uri) ?: type?.takeUnless { '*' in it } ?: "application/octet-stream"
        var name: String? = null
        var size: Long? = null
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
            if (!row.moveToFirst()) return@use
            name = row.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let(row::getString)
            size = row.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !row.isNull(it) }?.let(row::getLong)
        }
        return SharedFile(fileName(name ?: uri.lastPathSegment.orEmpty(), mime), mime, size) {
            try {
                resolver.openInputStream(uri) ?: throw IOException("nothing to read")
            } catch (error: RuntimeException) {
                throw IOException("the other app does not give the file", error)
            }
        }
    }

    /** The last part of the name, with an ending: programs on the dev machine go by it. */
    private fun fileName(given: String, mime: String): String {
        val name = given.substringAfterLast('/').trim().ifEmpty { "shared" }
        val ending = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
        return if ('.' in name || ending == null) name else "$name.$ending"
    }

    companion object {
        /** Null when the intent shares nothing this app can take. */
        fun of(context: Context, intent: Intent): SharedIntent? = try {
            // The declared types of the lists' elements are only a promise of the other app, hence filterIsInstance.
            val texts = listOfNotNull(intent.getCharSequenceExtra(Intent.EXTRA_TEXT)).ifEmpty { intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT).orEmpty() }
                .filterIsInstance<CharSequence>().map(CharSequence::toString).filter(String::isNotEmpty)
            val files = when (intent.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                else -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            }.filterIsInstance<Uri>().filter { belongsToAnotherApp(context, it) }
            SharedIntent(texts, files, intent.type).takeIf { texts.isNotEmpty() || files.isNotEmpty() }
        } catch (unreadable: RuntimeException) {
            // Extras are unpacked only now, and what does not fit throws one of several exceptions, depending on the Android version.
            null
        }

        /** This app could open a `file:` address or one of its own provider itself, and would hand its private files to the page. */
        private fun belongsToAnotherApp(context: Context, uri: Uri): Boolean {
            // Android finds the provider by what follows the last @ of the decoded name; before it is the number of a user.
            val provider = uri.authority.orEmpty().substringAfterLast('@')
            return uri.scheme == ContentResolver.SCHEME_CONTENT && provider.isNotEmpty() && !provider.startsWith(context.packageName)
        }
    }
}
