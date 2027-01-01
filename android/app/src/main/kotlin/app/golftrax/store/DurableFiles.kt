package app.golftrax.store

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.READ
import java.security.MessageDigest

data class StoredText(val id: String, val text: String)

/**
 * Texts kept one per file. [put] returns only once the text would survive the
 * battery dying: written to a temporary file, synced, renamed over the old one,
 * and the folder synced. A reader therefore sees the old text or the new, never
 * a mixture.
 *
 * File = byte length of the id, newline, id, text (UTF-8). Any id is allowed.
 */
class DurableFiles(private val dir: File) {

    fun put(id: String, text: String) = synchronized(LOCK) {
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Can't create $dir")
        val target = fileFor(id)
        val temp = File(dir, target.name + TEMP)
        val idBytes = id.toByteArray()
        FileOutputStream(temp).use { out ->
            out.write("${idBytes.size}\n".toByteArray() + idBytes + text.toByteArray())
            out.fd.sync()
        }
        Files.move(temp.toPath(), target.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        syncDir()
    }

    fun remove(id: String) = synchronized(LOCK) {
        if (Files.deleteIfExists(fileFor(id).toPath())) syncDir()
    }

    /** Everything readable, ordered by id. One bad file must not hide the others. */
    fun all(onUnreadable: (File) -> Unit = {}): List<StoredText> = synchronized(LOCK) {
        dir.listFiles { f -> f.name.endsWith(SUFFIX) }.orEmpty().mapNotNull { file ->
            val item = try {
                decode(file.readBytes())
            } catch (_: IOException) {
                null
            }
            if (item == null) onUnreadable(file)
            item
        }.sortedBy { it.id }
    }

    private fun decode(bytes: ByteArray): StoredText? {
        val newline = bytes.indexOf('\n'.code.toByte())
        if (newline < 1) return null
        val length = bytes.decodeToString(0, newline).toIntOrNull() ?: return null
        val start = newline + 1
        if (length < 0 || length > bytes.size - start) return null
        return StoredText(
            id = bytes.decodeToString(start, start + length),
            text = bytes.decodeToString(start + length),
        )
    }

    private fun fileFor(id: String): File {
        val hash = MessageDigest.getInstance("SHA-256").digest(id.toByteArray())
        return File(dir, hash.joinToString("") { "%02x".format(it) } + SUFFIX)
    }

    private fun syncDir() {
        try {
            FileChannel.open(dir.toPath(), READ).use { it.force(true) }
        } catch (_: IOException) {
            // Not every file system can sync a folder; the file itself is synced.
        }
    }

    private companion object {
        /** The plugin and the background service use the same folders. */
        val LOCK = Any()
        const val SUFFIX = ".txt"
        const val TEMP = ".tmp"
    }
}
