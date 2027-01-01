package app.golftrax.wear

import android.view.accessibility.AccessibilityManager
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyListScope
import androidx.wear.compose.material3.FilledTonalButton
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.TextButton
import app.golftrax.scorecore.ScoreEntry
import app.golftrax.scorecore.ScoreField
import kotlinx.coroutines.delay

@Composable
fun WaitingScreen(unfinished: List<Card>, model: RoundViewModel) {
    ListScreen {
        item { Heading("No round yet") }
        item { Note("Start a round in GolfTrax on your phone. It appears here by itself.") }
        // Scores are never dropped for being old, so an old round must stay reachable.
        unfinishedRounds(unfinished, model)
    }
}

private fun ScalingLazyListScope.unfinishedRounds(rounds: List<Card>, model: RoundViewModel) {
    for (card in rounds) {
        item { OtherButton(card.course, "${card.holes.size - card.missing.size} holes scored") { model.pick(card.id) } }
    }
}

/** After a tap is on disk: what was recorded, with Undo, then on to the next hole. */
@Composable
fun SavedScreen(saved: Saved, model: RoundViewModel) {
    // A bouncing finger lands here instead of on the next hole's scores.
    var live by remember(saved) { mutableStateOf(false) }
    val accessibility = LocalContext.current.getSystemService(AccessibilityManager::class.java)
    LaunchedEffect(saved) {
        delay(400)
        live = true
        val controls = AccessibilityManager.FLAG_CONTENT_CONTROLS or AccessibilityManager.FLAG_CONTENT_TEXT
        delay(accessibility?.getRecommendedTimeoutMillis(3_000, controls)?.toLong() ?: 3_000L)
        model.dismissSaved()
    }
    Column(
        Modifier
            .fillMaxSize()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                enabled = live,
                onClickLabel = "Next hole",
                onClick = model::dismissSaved,
            )
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
    ) {
        Text(
            "Hole ${saved.hole} saved\n${saved.text}",
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive },
            textAlign = TextAlign.Center,
            fontSize = fitted(16, 20.dp),
        )
        FilledTonalButton(onClick = { if (live) model.undo(saved) }, label = { Text("Undo") })
    }
}

@Composable
fun MenuScreen(card: Card, hole: HoleCard, model: RoundViewModel) {
    ListScreen {
        item { Heading("Hole ${hole.number}") }
        for (conflict in hole.conflicts) {
            item { OtherButton(conflictText(conflict), "Choose one", warn = true) { model.go(Screen.CONFLICT) } }
        }
        item { OtherButton("Other score") { model.go(Screen.OTHER) } }
        item { OtherButton("All holes", "${card.missing.size} to play") { model.go(Screen.HOLES) } }
        item { MainButton("Back to hole ${hole.number}") { model.go(Screen.HOLE) } }
        if (fairwayApplies(hole.par)) {
            item { Note("Flick a score right if you hit the fairway, left if you missed.") }
        }
    }
}

/** Any legal value, including none. Only what the player changes is recorded. */
@Composable
fun OtherScreen(hole: HoleCard, model: RoundViewModel) {
    var score by rememberSaveable(hole.number) { mutableStateOf(hole.score) }
    var putts by rememberSaveable(hole.number) { mutableStateOf(hole.putts) }
    var fairway by rememberSaveable(hole.number) { mutableStateOf(hole.fairway) }
    val s = score
    val p = putts
    val possible = s == null || p == null || isPossible(s, p)
    val entry: ScoreEntry = buildMap {
        if (score != hole.score) put(ScoreField.SCORE, score)
        if (putts != hole.putts) put(ScoreField.PUTTS, putts)
        if (fairway != hole.fairway) put(ScoreField.FAIRWAY, fairway)
    }
    ListScreen(startAt = 1) {
        item { Heading("Hole ${hole.number}, par ${hole.par}") }
        item { Stepper("Score", score, ScoreField.SCORE.range, hole.par) { score = it } }
        item { Stepper("Putts", putts, ScoreField.PUTTS.range, 2) { putts = it } }
        if (fairwayApplies(hole.par)) {
            item {
                val now = when (fairway) {
                    1 -> "Hit"
                    0 -> "Missed"
                    else -> "Blank"
                }
                OtherButton("Fairway", now) {
                    fairway = when (fairway) {
                        null -> 1
                        1 -> 0
                        else -> null
                    }
                }
            }
        }
        item {
            when {
                !possible -> Note("Putts must be fewer than the score.")
                entry.isEmpty() -> MainButton("Back") { model.go(Screen.HOLE) }
                else -> MainButton("Save") { model.enter(hole.number, entry) }
            }
        }
    }
}

/** From blank, either button starts at `first`; stepping below the range is blank again. */
@Composable
private fun Stepper(name: String, value: Int?, range: IntRange, first: Int, set: (Int?) -> Unit) {
    val shown = value?.toString() ?: "–"
    Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
        StepButton("−", "$name, one less") {
            set(if (value == null) first else (value - 1).takeIf { it in range })
        }
        Column(
            Modifier.clearAndSetSemantics {
                contentDescription = "$name ${value ?: "blank"}"
                liveRegion = LiveRegionMode.Polite
            },
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(name, fontSize = 12.sp)
            Text(shown, fontSize = fitted(24, 32.dp))
        }
        StepButton("+", "$name, one more") {
            set(if (value == null) first else minOf(value + 1, range.last))
        }
    }
}

@Composable
private fun StepButton(sign: String, spoken: String, onClick: () -> Unit) {
    TextButton(onClick = onClick, modifier = Modifier.size(52.dp).semantics { contentDescription = spoken }) {
        Text(sign, fontSize = fitted(28, 34.dp), modifier = Modifier.clearAndSetSemantics {})
    }
}

@Composable
fun HolesScreen(card: Card, current: Int, model: RoundViewModel) {
    val at = card.holes.indexOfFirst { it.number == current }.coerceAtLeast(0)
    // With every hole scored, the next thing to do is finish.
    ListScreen(startAt = if (card.missing.isEmpty()) card.holes.size + 1 else at + 1) {
        item { Heading("${toParText(card.toPar)} (${card.total})") }
        for (hole in card.holes) {
            item {
                val disputed = hole.conflicts.isNotEmpty()
                val detail = when {
                    disputed -> hole.conflicts.joinToString("\n", transform = ::conflictText)
                    else -> describe(hole.score, hole.putts, hole.fairway)
                }
                OtherButton("${hole.number}   Par ${hole.par}", detail, warn = disputed) {
                    model.goToHole(hole.number)
                    if (disputed) model.go(Screen.CONFLICT)
                }
            }
        }
        item {
            when {
                card.done -> MainButton("Done") { model.go(Screen.FINISHED) }
                card.missing.isEmpty() -> MainButton("Finish round") { model.finish() }
                else -> MainButton("Finish round") { model.go(Screen.CONFIRM_FINISH) }
            }
        }
    }
}

@Composable
fun ConflictScreen(hole: HoleCard, model: RoundViewModel) {
    ListScreen {
        item { Heading("Hole ${hole.number}") }
        for (conflict in hole.conflicts) {
            item { Note("${fieldName(conflict.field)}: which is right?") }
            for ((label, value) in choices(conflict)) {
                item { OtherButton(label) { model.choose(hole.number, conflict.field, value) } }
            }
        }
        item { OtherButton("Enter another score") { model.go(Screen.HOLE) } }
    }
}

@Composable
fun ConfirmFinishScreen(card: Card, model: RoundViewModel) {
    val missing = card.missing
    ListScreen {
        item { Note("No score on ${if (missing.size == 1) "hole" else "holes"} ${missing.joinToString(", ")}.") }
        item { OtherButton("Finish anyway") { model.finish() } }
        item { MainButton("Keep playing") { model.goToHole(missing.first()) } }
    }
}

@Composable
fun FinishedScreen(card: Card, unfinished: List<Card>, model: RoundViewModel) {
    ListScreen {
        item { Heading("Round finished") }
        item { Text("${card.total} (${toParText(card.toPar)})", fontSize = fitted(30, 40.dp)) }
        item { Note(if (card.onPhone) "Saved on your phone." else "Saved on this watch. It goes to your phone when the two connect.") }
        item { OtherButton("Fix a score") { model.go(Screen.HOLES) } }
        unfinishedRounds(unfinished, model)
    }
}
