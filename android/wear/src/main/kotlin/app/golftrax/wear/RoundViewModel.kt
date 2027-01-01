package app.golftrax.wear

import android.app.Application
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import app.golftrax.scorecore.ScoreEntry
import app.golftrax.scorecore.ScoreField
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

class RoundViewModel(application: Application, private val memory: SavedStateHandle) : AndroidViewModel(application) {
    private val app = application as WearApp
    private val _ui = MutableStateFlow(
        UiState(
            resume = memory.get<String>(ROUND)?.let { round -> memory.get<Int>(HOLE)?.let { round to it } },
        ),
    )
    val ui: StateFlow<UiState> = _ui.asStateFlow()

    /** One write at a time; a touch during it is not felt and not recorded. */
    private var writing = false
    private val refreshing = Mutex()

    init {
        viewModelScope.launch {
            app.scores.changes.collect {
                try {
                    refresh()
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    Log.e(TAG, "Could not open the scores", e)
                    set(_ui.value.copy(error = "Can't open the scores. Restart the watch."))
                }
            }
        }
    }

    /** On screen again: catch up on anything either side missed while it was not. */
    fun catchUp() {
        app.inBackground {
            try {
                app.link.readLatest()
            } finally {
                app.link.publish(always = true)
            }
        }
    }

    /** In turn, so an older snapshot can never replace a newer one. */
    private suspend fun refresh() = refreshing.withLock {
        val now = withContext(Dispatchers.IO) { app.scores.snapshot() }
        set(reduce(_ui.value, now))
    }

    private fun set(next: UiState) {
        _ui.value = next
        next.card?.let {
            memory[ROUND] = it.id
            memory[HOLE] = next.hole
        }
    }

    fun go(screen: Screen) = set(_ui.value.copy(screen = screen))

    fun goToHole(number: Int) = set(_ui.value.copy(screen = Screen.HOLE, hole = number))

    /** Returns false when there is nowhere further back inside the app. */
    fun back(): Boolean {
        set(backFrom(_ui.value) ?: return false)
        return true
    }

    fun dismissSaved() = set(_ui.value.copy(saved = null))

    fun dismissError() = set(_ui.value.copy(error = null))

    fun pick(round: String) {
        set(_ui.value.copy(picked = round))
        viewModelScope.launch { refresh() }
    }

    fun enter(hole: Int, entry: ScoreEntry) {
        val card = _ui.value.card ?: return
        val before = card.hole(hole)
        write({ app.scores.enter(card.id, hole, entry) }) {
            val after = it.card?.hole(hole) ?: return@write it
            val text = describe(after.score, after.putts, after.fairway)
            moveOn(it, hole).copy(saved = Saved(hole, text, undoOf(before, entry)))
        }
    }

    /** Settle a disagreement. Stays put: there may be another on the same hole. */
    fun choose(hole: Int, field: ScoreField, value: Int?) {
        val card = _ui.value.card ?: return
        write({ app.scores.enter(card.id, hole, mapOf(field to value)) }) {
            if (it.card?.hole(hole)?.conflicts.isNullOrEmpty()) it.copy(screen = Screen.HOLES) else it
        }
    }

    fun undo(saved: Saved) {
        val card = _ui.value.card ?: return
        write({ app.scores.enter(card.id, saved.hole, saved.undo) }) {
            it.copy(screen = Screen.HOLE, hole = saved.hole, saved = null)
        }
    }

    fun finish() {
        val card = _ui.value.card ?: return
        write({ app.scores.finish(card.id) }) { it.copy(screen = Screen.FINISHED, saved = null) }
    }

    /** Disk first, then the haptic, then the screen (docs/MOBILE.md §6). */
    private fun write(save: () -> Unit, then: (UiState) -> UiState) {
        if (writing) return
        writing = true
        viewModelScope.launch {
            try {
                // A tap that reached us is finished even if the screen goes away.
                withContext(NonCancellable + Dispatchers.IO) { save() }
                buzz(VibrationEffect.EFFECT_CLICK)
                refresh()
                set(then(_ui.value))
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                Log.e(TAG, "Could not save", e)
                buzz(VibrationEffect.EFFECT_DOUBLE_CLICK)
                set(_ui.value.copy(error = "Not saved. Please enter it again."))
            } finally {
                writing = false
            }
            app.inBackground { app.link.publish() }
        }
    }

    private fun buzz(effect: Int) {
        app.getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createPredefined(effect))
    }

    private companion object {
        const val TAG = "GolfTrax"
        const val ROUND = "round"
        const val HOLE = "hole"
    }
}
