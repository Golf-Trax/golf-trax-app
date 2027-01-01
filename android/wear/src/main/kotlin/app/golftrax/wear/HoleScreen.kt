package app.golftrax.wear

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Text
import app.golftrax.scorecore.ScoreEntry

private val CellColor = Color(0xFF262626)
private val ParRowColor = Brand
private val PressedColor = Color(0xFF15803D)

/**
 * One touch per hole. Nine cells, each a quarter of the screen wide and high: 48dp
 * on the smallest (192dp) round watch, and rounded so that the corner cells just
 * clear the edge. The strips above and below carry the hole and the total.
 */
@Composable
fun HoleScreen(card: Card, hole: HoleCard, model: RoundViewModel) {
    var top by rememberSaveable(card.id, hole.number) { mutableIntStateOf(firstTop(hole.par, hole.score)) }
    val crown = with(LocalDensity.current) { remember(hole.number) { CrownRows(40.dp.toPx()) } }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val more = { model.go(Screen.MENU) }

    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            .systemGestureExclusion()
            .onRotaryScrollEvent {
                top = moveTop(hole.par, top, crown.turn(it.verticalScrollPixels))
                true
            }
            .focusRequester(focus)
            .focusable(),
        contentAlignment = Alignment.Center,
    ) {
        val cell = minOf(maxWidth, maxHeight) / 4
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(
                Modifier.height(cell / 2).clearAndSetSemantics { contentDescription = holeSpoken(hole, card.toPar) },
                contentAlignment = Alignment.BottomCenter,
            ) {
                StripText(holeLine(hole), Color.White)
            }
            Grid(
                hole = hole,
                top = top,
                cell = cell,
                onEntry = { model.enter(hole.number, it) },
                onScroll = { rows ->
                    val next = moveTop(hole.par, top, rows)
                    // Swiping on past the highest scores opens "More"; the crown never does.
                    if (next == top && rows > 0) more() else top = next
                },
            )
            // Shorter than 48dp because the circle leaves no more. It is a shortcut:
            // swiping up twice anywhere on the grid leads to the same screen.
            Box(
                Modifier
                    .height(cell / 2)
                    .width(cell * 2)
                    .clickable(onClickLabel = "Other score, all holes", role = Role.Button, onClick = more),
                contentAlignment = Alignment.TopCenter,
            ) {
                if (hole.conflicts.isEmpty()) {
                    StripText("${toParText(card.toPar)}  More ▾", Color.White)
                } else {
                    StripText("2 scores ▾", Warning)
                }
            }
        }
        ScoreScrollBar(hole.par, top, Modifier.fillMaxSize())
    }
}

@Composable
private fun StripText(text: String, color: Color) {
    CellText(AnnotatedString(text), color, fitted(14, 15.dp))
}

@Composable
private fun Grid(hole: HoleCard, top: Int, cell: Dp, onEntry: (ScoreEntry) -> Unit, onScroll: (Int) -> Unit) {
    val px = with(LocalDensity.current) { cell.toPx() }
    val still = with(LocalDensity.current) { 10.dp.toPx() }
    val flick = with(LocalDensity.current) { 20.dp.toPx() }
    var pressed by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    val rows = top until top + VISIBLE_SCORES

    fun touch(score: Int, putts: Int, touch: Touch) {
        if (touch is Touch.Scroll) onScroll(touch.rows) else entryFor(hole.par, score, putts, touch)?.let(onEntry)
    }
    // The gesture loop below outlives a recomposition, so it must see the newest row and hole.
    val latestTouch by rememberUpdatedState(::touch)
    val latestTop by rememberUpdatedState(top)

    Column(
        Modifier.pointerInput(px) {
            awaitEachGesture {
                val down = awaitFirstDown()
                val putts = (down.position.x / px).toInt().coerceIn(0, PUTTS.last - 1) + 1
                val score = latestTop + (down.position.y / px).toInt().coerceIn(0, VISIBLE_SCORES - 1)
                pressed = score to putts
                var moved = Offset.Zero
                try {
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id }
                        // Taken by the system (a palm, a gesture from the edge): not a tap.
                        if (change == null || change.isConsumed) return@awaitEachGesture
                        moved = change.position - down.position
                        change.consume()
                        if (!change.pressed) break
                    }
                } finally {
                    pressed = null
                }
                latestTouch(score, putts, touchOf(moved.x, moved.y, still, flick, px))
            }
        },
    ) {
        for (score in rows) {
            Row {
                for (putts in PUTTS) {
                    Cell(
                        hole = hole,
                        score = score,
                        putts = putts,
                        size = cell,
                        pressed = pressed == score to putts,
                        act = { touch(score, putts, it) },
                    )
                }
            }
        }
    }
}

@Composable
private fun Cell(hole: HoleCard, score: Int, putts: Int, size: Dp, pressed: Boolean, act: (Touch) -> Unit) {
    val possible = isPossible(score, putts)
    val shape = RoundedCornerShape(size / 3)
    val current = hole.score == score && hole.putts == putts
    val color = when {
        !possible -> Color.Black
        pressed -> PressedColor
        score == hole.par -> ParRowColor
        else -> CellColor
    }
    val ink = if (possible) Color.White else Color(0xFF6B6B6B)
    Column(
        Modifier
            .size(size)
            .padding(1.dp)
            .clip(shape)
            .background(color)
            .then(if (current) Modifier.border(2.dp, Color.White, shape) else Modifier)
            .clearAndSetSemantics {
                contentDescription = describe(score, putts, null)
                role = Role.Button
                selected = current
                if (possible) {
                    onClick(label = "Save") {
                        act(Touch.Tap)
                        true
                    }
                } else {
                    disabled()
                }
                customActions = buildList {
                    fun add(label: String, touch: Touch) = add(
                        CustomAccessibilityAction(label) {
                            act(touch)
                            true
                        },
                    )
                    if (possible && fairwayApplies(hole.par)) {
                        add(describe(score, putts, 1), Touch.Flick(right = true))
                        add(describe(score, putts, 0), Touch.Flick(right = false))
                    }
                    add("Higher scores", Touch.Scroll(1))
                    add("Lower scores", Touch.Scroll(-1))
                }
            },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        // There is room above for the name from about 224dp up; the row for par is
        // green on every size.
        if (size >= 56.dp) CellText(AnnotatedString(scoreName(score, hole.par)), ink, fitted(12, 12.dp))
        // Two figures need more width than one.
        val wide = score > 9
        val figure = if (wide) fitted(19, 19.dp) else fitted(23, 25.dp)
        val small = if (wide) fitted(13, 13.dp) else fitted(16, 17.dp)
        CellText(
            buildAnnotatedString {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append("$score") }
                withStyle(SpanStyle(fontSize = small)) { append(" ${putts}p") }
            },
            ink,
            figure,
        )
    }
}

/** One line, no taller than its letters: the theme's line height is too much for a cell. */
@Composable
private fun CellText(text: AnnotatedString, color: Color, size: TextUnit) {
    Text(text, color = color, fontSize = size, lineHeight = size * 1.2f, maxLines = 1, softWrap = false)
}

/** Where the three rows are in the range, drawn on the right edge beside the middle row. */
@Composable
private fun ScoreScrollBar(par: Int, top: Int, modifier: Modifier) {
    val scores = gridScores(par)
    val count = scores.last - scores.first + 1
    Box(
        modifier.drawBehind {
            val line = 4.dp.toPx()
            val sweep = 40f
            val inset = line
            val corner = Offset(inset, inset)
            val area = Size(size.width - 2 * inset, size.height - 2 * inset)
            val stroke = Stroke(line, cap = StrokeCap.Round)
            drawArc(Color.DarkGray, -sweep / 2, sweep, useCenter = false, topLeft = corner, size = area, style = stroke)
            drawArc(
                Color.White,
                -sweep / 2 + sweep * (top - scores.first) / count,
                sweep * VISIBLE_SCORES / count,
                useCenter = false,
                topLeft = corner,
                size = area,
                style = stroke,
            )
        },
    )
}
