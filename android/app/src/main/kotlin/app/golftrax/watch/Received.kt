package app.golftrax.watch

import android.content.Context
import app.golftrax.store.StoredText
import java.io.File

/** Where the background service and the open app meet. Both run in this process. */
internal object Received {
    private var inbox: WatchInbox? = null

    /** The open app, if there is one. Called after the message is on disk. */
    @Volatile
    var listener: ((StoredText) -> Unit)? = null

    /** Set while the app is open: read the watch's newest message again, as one failed to arrive. */
    @Volatile
    var readAgain: (() -> Unit)? = null

    /** Not in the backed-up folder: a message means nothing on another phone. */
    @Synchronized
    fun inbox(context: Context): WatchInbox =
        inbox ?: WatchInbox(File(context.applicationContext.noBackupFilesDir, "watch-inbox")).also { inbox = it }

    fun store(context: Context, text: String) {
        val message = inbox(context).add(text) ?: return
        listener?.invoke(message)
    }
}
