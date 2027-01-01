package app.golftrax.scorecore

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.channels.OverlappingFileLockException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.TRUNCATE_EXISTING
import java.nio.file.StandardOpenOption.WRITE
import java.util.zip.CRC32

/**
 * The append-only file under the store (docs/MOBILE.md §6). It knows nothing
 * about golf: it keeps lines, and [append] returns only once a line is on disk.
 *
 * A line is `\n<text>\t<CRC-32, 8 hex digits>\n`. The newline in front means one
 * damaged byte, even a damaged newline, can cost at most the line it is in.
 *
 * Not thread-safe; [WatchStore] serialises access.
 */
internal class Journal(
    private val dir: File,
    private val syncDir: (File) -> Unit,
    /** Called before each step that touches the disk; tests "crash" here by throwing. */
    private val step: (String) -> Unit = {},
) : Closeable {
    private val file = File(dir, "journal")
    private val temp = File(dir, "journal.tmp")
    private val lock: FileChannel
    private var channel: FileChannel

    /** Where the next line goes. Anything past it is a torn or failed write. */
    private var end = 0L
    private var tailIsClean = true

    /** False from creating or renaming the file until the directory is synced. */
    private var nameIsDurable = false

    /** What was readable when the file was opened. */
    val lines: List<String>

    val size: Long get() = end

    init {
        if (!dir.isDirectory) {
            if (!dir.mkdirs() && !dir.isDirectory) throw IOException("cannot create $dir")
            dir.absoluteFile.parentFile?.let(syncDir)
        }
        lock = FileChannel.open(File(dir, "lock").toPath(), CREATE, WRITE)
        var opened: FileChannel? = null
        try {
            val held = try {
                lock.tryLock()
            } catch (_: OverlappingFileLockException) {
                null
            }
            if (held == null) throw IOException("$dir is in use by another process")
            // Left by a compaction that never finished; the real journal is complete.
            Files.deleteIfExists(temp.toPath())
            opened = FileChannel.open(file.toPath(), CREATE, READ, WRITE)
            channel = opened
            val bytes = readAll(opened)
            lines = scan(bytes)
        } catch (e: Throwable) {
            opened?.close()
            lock.close()
            throw e
        }
    }

    /** Keep every line whose checksum holds, wherever damage lies, and find the end. */
    private fun scan(bytes: ByteArray): List<String> {
        val out = ArrayList<String>()
        var from = 0
        while (from < bytes.size) {
            var to = from
            while (to < bytes.size && bytes[to] != NEWLINE) to++
            val line = decode(bytes, from, to)
            if (line != null) out += line
            // A finished line, good or damaged, stays. An unfinished one stays only if
            // it is whole: then just its newline was lost, and the next line brings one.
            if (to < bytes.size) end = to + 1L else if (line != null) end = to.toLong()
            from = to + 1
        }
        tailIsClean = end == bytes.size.toLong()
        return out
    }

    /** Write a line and wait for the disk. If this throws, the line does not count. */
    fun append(text: String) {
        if (!nameIsDurable) {
            step("sync-dir")
            syncDir(dir)
            nameIsDurable = true
        }
        if (!tailIsClean) {
            step("truncate")
            channel.truncate(end)
            tailIsClean = true
        }
        val bytes = encode(text)
        tailIsClean = false
        step("append")
        writeAll(channel, bytes, end)
        step("force")
        channel.force(true)
        end += bytes.size
        tailIsClean = true
    }

    /**
     * Replace everything with `texts`. The old file stays complete and in use until
     * the new one is on disk, so a crash or error at any step leaves one of them.
     */
    fun rewrite(texts: List<String>) {
        var renamed = false
        val next = FileChannel.open(temp.toPath(), CREATE, TRUNCATE_EXISTING, READ, WRITE)
        try {
            var at = 0L
            for (text in texts) {
                step("rewrite")
                val bytes = encode(text)
                writeAll(next, bytes, at)
                at += bytes.size
            }
            step("rewrite-force")
            next.force(true)
            step("rename")
            Files.move(temp.toPath(), file.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
            renamed = true
            // From here the new file is the journal. Until the directory is synced a
            // power cut could bring the old name back, so no line counts before that.
            val old = channel
            channel = next
            end = at
            tailIsClean = true
            nameIsDurable = false
            old.close()
            step("rename-sync")
            syncDir(dir)
            nameIsDurable = true
        } finally {
            if (!renamed) next.close()
        }
    }

    override fun close() {
        channel.close()
        lock.close()
    }

    companion object {
        private const val NEWLINE = '\n'.code.toByte()
        private const val TAB = '\t'.code.toByte()

        fun encode(text: String): ByteArray {
            val body = text.toByteArray(Charsets.UTF_8)
            require(NEWLINE !in body)
            return "\n".toByteArray() + body + "\t${checksum(body, 0, body.size)}\n".toByteArray()
        }

        private fun decode(bytes: ByteArray, from: Int, to: Int): String? {
            val tab = to - 9
            if (tab < from || bytes[tab] != TAB) return null
            if (String(bytes, tab + 1, 8, Charsets.ISO_8859_1) != checksum(bytes, from, tab - from)) return null
            return String(bytes, from, tab - from, Charsets.UTF_8)
        }

        private fun checksum(bytes: ByteArray, from: Int, length: Int): String =
            CRC32().apply { update(bytes, from, length) }.value.toString(16).padStart(8, '0')

        private fun readAll(channel: FileChannel): ByteArray {
            val buffer = ByteBuffer.allocate(channel.size().toInt())
            while (buffer.hasRemaining()) if (channel.read(buffer, buffer.position().toLong()) < 0) break
            return buffer.array().copyOf(buffer.position())
        }

        private fun writeAll(channel: FileChannel, bytes: ByteArray, at: Long) {
            val buffer = ByteBuffer.wrap(bytes)
            while (buffer.hasRemaining()) channel.write(buffer, at + buffer.position())
        }

        /** Makes a created or renamed name survive a power cut (Linux, macOS). */
        fun syncDirectory(dir: File) {
            FileChannel.open(dir.toPath(), READ).use { it.force(true) }
        }
    }
}
