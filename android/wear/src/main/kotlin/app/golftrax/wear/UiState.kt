package app.golftrax.wear

import app.golftrax.scorecore.ScoreEntry

enum class Screen { LOADING, WAITING, HOLE, MENU, OTHER, HOLES, CONFLICT, CONFIRM_FINISH, FINISHED }

/** Shown for a few seconds after a tap is on disk. */
data class Saved(val hole: Int, val text: String, val undo: ScoreEntry)

/** What the store held at one moment. */
data class Snapshot(val active: String?, val cards: List<Card>)

data class UiState(
    val screen: Screen = Screen.LOADING,
    val card: Card? = null,
    val hole: Int = 0,
    /** False once the phone has the whole finished round and the watch let it go. */
    val held: Boolean = false,
    val active: String? = null,
    /** A round the player picked on the waiting screen, over the phone's choice. */
    val picked: String? = null,
    /** Unfinished rounds still on the watch. */
    val unfinished: List<Card> = emptyList(),
    val saved: Saved? = null,
    val error: String? = null,
    /** Round and hole from before the system closed the app. */
    val resume: Pair<String, Int>? = null,
)

/** The screen after the store changed, whoever changed it. */
fun reduce(s: UiState, now: Snapshot): UiState {
    val picked = s.picked.takeIf { now.active == s.active }
    val card = now.cards.find { it.id == picked } ?: now.cards.find { it.id == now.active }
    val next = s.copy(active = now.active, picked = picked, unfinished = now.cards.filter { !it.done })
    if (card == null) {
        // The phone has it all: keep showing the result rather than a blank watch.
        return if (s.card?.done == true) {
            next.copy(screen = Screen.FINISHED, held = false)
        } else {
            next.copy(screen = Screen.WAITING, card = null, held = false, saved = null)
        }
    }
    if (card.id != s.card?.id) {
        val hole = s.resume?.takeIf { it.first == card.id && card.holes.any { h -> h.number == it.second } }?.second
        return next.copy(
            screen = if (card.done) Screen.FINISHED else Screen.HOLE,
            card = card,
            held = true,
            hole = hole ?: startHole(card),
            saved = null,
            resume = null,
        )
    }
    val same = next.copy(card = card, held = true)
    if (card.done && !s.card.done) return same.copy(screen = Screen.FINISHED, saved = null)
    // The phone scored the hole we were waiting on: follow it.
    val overtaken = s.screen == Screen.HOLE && s.saved == null &&
        s.card.hole(s.hole).score == null && card.hole(s.hole).score != null
    return if (overtaken) moveOn(same, s.hole) else same
}

/** Leave a scored hole: for the next empty one, or the list when there is none. */
fun moveOn(s: UiState, from: Int): UiState {
    val card = s.card ?: return s
    val next = nextHole(card, from)
    return when {
        next != null -> s.copy(screen = Screen.HOLE, hole = next)
        card.done -> s.copy(screen = Screen.FINISHED)
        else -> s.copy(screen = Screen.HOLES)
    }
}

/** Where a swipe back leads; null leaves the app. */
fun backFrom(s: UiState): UiState? = when (s.screen) {
    Screen.MENU, Screen.CONFLICT -> s.copy(screen = Screen.HOLE)
    Screen.OTHER -> s.copy(screen = Screen.MENU)
    Screen.HOLES -> s.copy(screen = if (s.card?.done == true) Screen.FINISHED else Screen.HOLE)
    Screen.CONFIRM_FINISH -> s.copy(screen = Screen.HOLES)
    Screen.HOLE, Screen.LOADING, Screen.WAITING, Screen.FINISHED -> null
}
