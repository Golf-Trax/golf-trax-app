package app.golftrax.wear

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.ScalingLazyListScope
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.FilledTonalButton
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SwipeToDismissBox
import androidx.wear.compose.material3.Text

val Brand = Color(0xFF166534)
val Warning = Color(0xFFFBBF24)

private val Colors = ColorScheme(
    primary = Brand,
    onPrimary = Color.White,
    primaryContainer = Brand,
    onPrimaryContainer = Color.White,
)

/** The player's text size, but never so large that the text leaves its place. */
@Composable
fun fitted(size: Int, max: Dp): TextUnit = with(LocalDensity.current) { minOf(size.sp.toDp(), max).toSp() }

@Composable
fun GolfTraxApp(ui: UiState, model: RoundViewModel, ambient: Boolean, leave: () -> Unit) {
    MaterialTheme(colorScheme = Colors) {
        AppScaffold(timeText = {}) {
            Box(Modifier.fillMaxSize().background(Color.Black)) {
                val card = ui.card
                when {
                    ambient -> AmbientScreen(ui)
                    ui.error != null -> MessageScreen(ui.error, "OK", model::dismissError)
                    ui.saved != null -> {
                        BackHandler(onBack = model::dismissSaved)
                        SavedScreen(ui.saved, model)
                    }
                    ui.screen == Screen.LOADING -> Unit
                    ui.screen == Screen.HOLE && card != null -> {
                        // A flick right must never leave the screen. "More" is the way out.
                        BackHandler {}
                        // Keyed, so a finger that is down when the phone moves us to another
                        // hole can't score that one.
                        key(ui.hole) { HoleScreen(card, card.hole(ui.hole), model) }
                    }
                    else -> {
                        val back = { if (!model.back()) leave() }
                        BackHandler(onBack = back)
                        SwipeToDismissBox(onDismissed = back) { isBackground ->
                            if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black)) else Panel(ui, model)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Panel(ui: UiState, model: RoundViewModel) {
    val card = ui.card
    when {
        card == null -> WaitingScreen(ui.unfinished, model)
        ui.screen == Screen.MENU -> MenuScreen(card, card.hole(ui.hole), model)
        ui.screen == Screen.OTHER -> OtherScreen(card.hole(ui.hole), model)
        ui.screen == Screen.HOLES -> HolesScreen(card, ui.hole, model)
        ui.screen == Screen.CONFLICT -> ConflictScreen(card.hole(ui.hole), model)
        ui.screen == Screen.CONFIRM_FINISH -> ConfirmFinishScreen(card, model)
        else -> FinishedScreen(card, ui.unfinished, model)
    }
}

/** A scrolling screen: the scaffold adds the scroll bar, the list follows the crown. */
@Composable
fun ListScreen(startAt: Int = 0, content: ScalingLazyListScope.() -> Unit) {
    val state = rememberScalingLazyListState(initialCenterItemIndex = startAt)
    ScreenScaffold(scrollState = state) { padding ->
        ScalingLazyColumn(
            modifier = Modifier.fillMaxSize(),
            state = state,
            contentPadding = padding,
            content = content,
        )
    }
}

@Composable
fun Heading(text: String) {
    Text(
        text,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
        textAlign = TextAlign.Center,
        fontSize = 16.sp,
    )
}

@Composable
fun Note(text: String) {
    Text(
        text,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        textAlign = TextAlign.Center,
        fontSize = 14.sp,
    )
}

@Composable
fun MainButton(text: String, onClick: () -> Unit) {
    Button(onClick = onClick, modifier = Modifier.fillMaxWidth(), label = { Text(text) })
}

@Composable
fun OtherButton(text: String, detail: String? = null, warn: Boolean = false, onClick: () -> Unit) {
    FilledTonalButton(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
        secondaryLabel = detail?.let { { Text(it, color = if (warn) Warning else Color.Unspecified) } },
        label = { Text(text) },
    )
}

@Composable
fun MessageScreen(text: String, button: String, onClick: () -> Unit) {
    ListScreen {
        item { Note(text) }
        item { MainButton(button, onClick) }
    }
}

/** Ambient: outlines only, drawn once, nothing moving. */
@Composable
private fun AmbientScreen(ui: UiState) {
    val outline = with(LocalDensity.current) { TextStyle(drawStyle = Stroke(width = 1.dp.toPx())) }
    val card = ui.card
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        if (card == null) {
            Text("GolfTrax", color = Color.LightGray, fontSize = fitted(20, 28.dp), style = outline)
        } else {
            val hole = if (card.done) "Finished" else "Hole ${ui.hole}"
            Text(hole, color = Color.LightGray, fontSize = fitted(24, 32.dp), style = outline)
            Text(toParText(card.toPar), color = Color.LightGray, fontSize = fitted(44, 56.dp), style = outline)
        }
    }
}
