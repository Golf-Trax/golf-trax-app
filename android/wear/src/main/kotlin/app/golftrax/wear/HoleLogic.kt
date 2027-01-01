package app.golftrax.wear

import app.golftrax.scorecore.HeldRound
import app.golftrax.scorecore.ScoreConflict
import app.golftrax.scorecore.ScoreEntry
import app.golftrax.scorecore.ScoreField
import app.golftrax.scorecore.conflictsIn
import app.golftrax.scorecore.isDone
import app.golftrax.scorecore.winnerOf
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * What the scoring screen shows and what a touch on it records. No Android here,
 * so it is tested on the JVM.
 */

data class HoleCard(
    val number: Int,
    val par: Int,
    val yards: Int,
    val score: Int?,
    val putts: Int?,
    val fairway: Int?,
    val conflicts: List<ScoreConflict>,
)

data class Card(
    val id: String,
    val course: String,
    val holes: List<HoleCard>,
    val done: Boolean,
    /** The hole with the newest entry, from either device. */
    val lastEntered: Int?,
    /** Finished, and the phone has all of it. */
    val onPhone: Boolean = false,
    val finishedAt: Long? = null,
) {
    val missing: List<Int> get() = holes.filter { it.score == null }.map { it.number }
    val toPar: Int get() = holes.sumOf { h -> h.score?.let { it - h.par } ?: 0 }
    val total: Int get() = holes.sumOf { it.score ?: 0 }

    fun hole(number: Int): HoleCard = holes.first { it.number == number }
}

fun cardOf(round: HeldRound): Card {
    val conflicts = conflictsIn(round.ops)
    return Card(
        id = round.seed.id,
        course = round.seed.courseName.ifBlank { round.seed.clubName },
        holes = round.seed.holes.map { h ->
            HoleCard(
                number = h.holeNumber,
                par = h.par.roundToInt(),
                yards = h.yardage.roundToInt(),
                score = winnerOf(round.ops, h.holeNumber, ScoreField.SCORE),
                putts = winnerOf(round.ops, h.holeNumber, ScoreField.PUTTS),
                fairway = winnerOf(round.ops, h.holeNumber, ScoreField.FAIRWAY),
                conflicts = conflicts.filter { it.hole == h.holeNumber },
            )
        },
        done = isDone(round.ops),
        lastEntered = round.ops.filter { it.field != ScoreField.DONE }.maxByOrNull { it.t }?.hole,
        onPhone = round.onPhone,
        finishedAt = round.ops.filter { it.field == ScoreField.DONE }.maxOfOrNull { it.t },
    )
}

// The grid ------------------------------------------------------------------

/**
 * Twelve 48dp targets do not fit in a 192dp circle; nine do. So the grid shows
 * three scores at a time and the crown or a vertical swipe brings the others.
 */
const val VISIBLE_SCORES = 3
val PUTTS = 1..3

fun fairwayApplies(par: Int): Boolean = par >= 4

/** Scores the grid can reach. Anything else is under "Other score". */
fun gridScores(par: Int): IntRange = maxOf(1, par - 2)..par + 4

/** First score showing: par, bogey and double, or around what is already on the card. */
fun firstTop(par: Int, score: Int?): Int {
    val top = if (score == null || score in par until par + VISIBLE_SCORES) par else score - 1
    return moveTop(par, top, 0)
}

fun moveTop(par: Int, top: Int, rows: Int): Int {
    val scores = gridScores(par)
    return (top + rows).coerceIn(scores.first, scores.last - VISIBLE_SCORES + 1)
}

/** A ball that was putted n times was hit at least once before. */
fun isPossible(score: Int, putts: Int): Boolean = putts < score

fun scoreName(score: Int, par: Int): String = when (score - par) {
    -2 -> "Eagle"
    -1 -> "Birdie"
    0 -> "Par"
    1 -> "Bogey"
    2 -> "Double"
    else -> if (score > par) "+${score - par}" else "${score - par}"
}

/** The words of docs/MOBILE.md §8. */
fun describe(score: Int?, putts: Int?, fairway: Int?): String = listOfNotNull(
    score?.toString() ?: "no score",
    putts?.let(::puttsText),
    when (fairway) {
        1 -> "fairway hit"
        0 -> "fairway missed"
        else -> null
    },
).joinToString(", ")

fun puttsText(putts: Int): String = if (putts == 1) "1 putt" else "$putts putts"

// Touches -------------------------------------------------------------------

sealed interface Touch {
    data object Tap : Touch
    data class Flick(val right: Boolean) : Touch
    /** Positive shows higher scores. */
    data class Scroll(val rows: Int) : Touch
    data object Nothing : Touch
}

/**
 * What a finger that moved (dx, dy) meant. Between "still" and "clearly moved"
 * it means nothing: a guess would be recorded as a score.
 */
fun touchOf(dx: Float, dy: Float, still: Float, flick: Float, row: Float): Touch {
    val x = abs(dx)
    val y = abs(dy)
    return when {
        x <= still && y <= still -> Touch.Tap
        x >= flick && x > 1.5f * y -> Touch.Flick(right = dx > 0)
        y >= flick && y > 1.5f * x -> {
            val rows = maxOf(1, (y / row).roundToInt())
            Touch.Scroll(if (dy < 0) rows else -rows)
        }
        else -> Touch.Nothing
    }
}

/** What a tap or flick on a cell records, or null if it records nothing. */
fun entryFor(par: Int, score: Int, putts: Int, touch: Touch): ScoreEntry? {
    if (!isPossible(score, putts)) return null
    val tap = mapOf(ScoreField.SCORE to score, ScoreField.PUTTS to putts)
    return when (touch) {
        Touch.Tap -> tap
        is Touch.Flick ->
            if (fairwayApplies(par)) tap + (ScoreField.FAIRWAY to if (touch.right) 1 else 0) else null
        else -> null
    }
}

/** Turns crown movement into whole rows; a bezel click is one row. */
class CrownRows(private val pixelsPerRow: Float) {
    private var pending = 0f

    fun turn(pixels: Float): Int {
        if (pixels * pending < 0) pending = 0f
        pending += pixels
        if (abs(pending) < pixelsPerRow) return 0
        return (if (pending > 0) 1 else -1).also { pending = 0f }
    }
}

// Text ----------------------------------------------------------------------

fun toParText(toPar: Int): String = when {
    toPar == 0 -> "E"
    toPar > 0 -> "+$toPar"
    else -> "$toPar"
}

/** Short enough for the top of a 192dp circle. */
fun holeLine(h: HoleCard): String =
    listOfNotNull("${h.number}", "P${h.par}", if (h.yards > 0) "${h.yards}y" else null).joinToString(" ")

fun holeSpoken(h: HoleCard, toPar: Int): String = listOfNotNull(
    "Hole ${h.number}",
    "par ${h.par}",
    if (h.yards > 0) "${h.yards} yards" else null,
    "total ${when { toPar == 0 -> "even"; toPar > 0 -> "$toPar over"; else -> "${-toPar} under" }}",
).joinToString(", ")

private fun valueText(field: ScoreField, value: Int?): String = when {
    value == null -> "blank"
    field == ScoreField.FAIRWAY -> if (value == 1) "hit" else "missed"
    else -> "$value"
}

fun fieldName(field: ScoreField): String = when (field) {
    ScoreField.SCORE -> "Score"
    ScoreField.PUTTS -> "Putts"
    ScoreField.FAIRWAY -> "Fairway"
    ScoreField.DONE -> "Finished"
}

/** "Watch 5", "Phone 4": one per value, the one showing on the card first. */
fun choices(c: ScoreConflict): List<Pair<String, Int?>> = c.values.mapIndexed { i, v ->
    val who = if (c.devices[i].startsWith("w-")) "Watch" else "Phone"
    "$who ${valueText(c.field, v)}" to v
}

fun conflictText(c: ScoreConflict): String {
    val both = choices(c).joinToString(" / ") { it.first }
    return if (c.field == ScoreField.SCORE) both else "${fieldName(c.field)}: $both"
}

// Moving through the round --------------------------------------------------

/** Where to go once `from` is scored: on to the next empty hole, then back to any skipped. */
fun nextHole(card: Card, from: Int): Int? {
    val at = card.holes.indexOfFirst { it.number == from }
    val order = card.holes.drop(at + 1) + card.holes.take(at + 1)
    return order.firstOrNull { it.score == null }?.number
}

fun startHole(card: Card): Int =
    card.lastEntered?.let { last ->
        if (card.hole(last).score == null) last else nextHole(card, last) ?: last
    } ?: card.holes.first().number

/** The entry that puts back what `entry` replaced. */
fun undoOf(before: HoleCard, entry: ScoreEntry): ScoreEntry = entry.mapValues { (field, _) ->
    when (field) {
        ScoreField.SCORE -> before.score
        ScoreField.PUTTS -> before.putts
        ScoreField.FAIRWAY -> before.fairway
        ScoreField.DONE -> null
    }
}
