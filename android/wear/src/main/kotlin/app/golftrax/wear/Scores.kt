package app.golftrax.wear

import android.content.Context
import android.system.Os
import android.system.OsConstants
import app.golftrax.scorecore.ScoreEntry
import app.golftrax.scorecore.WatchStore
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** The store, plus a signal when it changes. Everything here touches the disk. */
class Scores(context: Context) {
    private val app = context.applicationContext
    private val store by lazy { WatchStore(File(app.filesDir, "scores"), ::syncDirectory) }

    private val _changes = MutableStateFlow(0)
    val changes: StateFlow<Int> = _changes.asStateFlow()

    fun snapshot(): Snapshot = Snapshot(store.phone?.active, store.rounds.map(::cardOf))

    /** Returns only once the tap is on disk. */
    fun enter(round: String, hole: Int, entry: ScoreEntry) {
        store.enter(round, hole, entry, System.currentTimeMillis())
        changed()
    }

    fun finish(round: String) {
        store.finish(round, System.currentTimeMillis())
        changed()
    }

    fun receive(message: String) {
        if (store.receive(message)) changed()
    }

    fun message(now: Long): String = store.publish(now)

    /**
     * Changes when there is something new to tell the phone: scores entered here, or
     * a different phone. Not when the phone's own scores arrive, or the two would
     * answer each other for ever.
     */
    fun news(): String {
        val own = store.rounds.flatMap { it.ops }.filter { it.device == store.device }.map { it.id }.sorted()
        return "${store.phone?.device} ${own.size} ${own.joinToString(",").hashCode()}"
    }

    private fun changed() {
        RoundNotice.show(app, snapshot())
        _changes.update { it + 1 }
    }

    private fun syncDirectory(dir: File) {
        val fd = Os.open(dir.path, OsConstants.O_RDONLY, 0)
        try {
            Os.fsync(fd)
        } finally {
            Os.close(fd)
        }
    }
}
