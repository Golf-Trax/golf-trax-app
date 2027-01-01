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
        val own = store.rounds.flatMap { it.ops }.filter { it.device == store.device }.map { it.id }
        return "${store.phone?.device} ${signature(own)}"
    }

    /** False until a message arrives, which is when the phone can be seen to lack something. */
    fun hasHeardPhone(): Boolean = store.lacking != null

    /** What the phone's latest message shows it lacks, or null for nothing. */
    fun lacks(): String? = signature(store.lacking.orEmpty())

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
