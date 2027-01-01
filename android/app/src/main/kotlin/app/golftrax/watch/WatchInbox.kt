package app.golftrax.watch

import app.golftrax.store.DurableFiles
import app.golftrax.store.StoredText
import java.io.File
import java.util.UUID

/**
 * Messages from the watch that JavaScript has not yet stored. They stay on disk
 * through crashes and restarts until [done] names them.
 */
class WatchInbox(dir: File, private val now: () -> Long = System::currentTimeMillis) {
    private val files = DurableFiles(dir)

    /** Store a message, or return null if the same text is already waiting. */
    @Synchronized
    fun add(text: String): StoredText? {
        val waiting = pending()
        if (waiting.any { it.text == text }) return null
        // Ids sort in order of arrival even if the clock steps back, and are never
        // reused, so a late `done` cannot delete a newer message.
        val last = waiting.maxOfOrNull { it.id.substringBefore('-').toLongOrNull() ?: 0L } ?: 0L
        val order = maxOf(now(), last + 1)
        val message = StoredText("%015d-%s".format(order, UUID.randomUUID()), text)
        files.put(message.id, message.text)
        return message
    }

    /** Oldest first. */
    fun pending(): List<StoredText> = files.all()

    fun done(ids: List<String>) = ids.forEach(files::remove)
}
