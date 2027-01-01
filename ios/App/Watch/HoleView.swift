import ScoreCore
import SwiftUI

/// The hole being played: one touch records it and moves on.
///
/// This is the root of its navigation stack, so the system's swipe back from the left
/// edge has nowhere to go and can't compete with a flick that starts in the left column.
/// Screens that can be swiped away (the hole list, Other) are sheets without flicks.
struct HoleView: View {
    @ObservedObject var model: WatchModel
    let open: WatchModel.OpenRound
    let hole: SeedHole
    @State private var topScore: Double
    @FocusState private var hasCrown: Bool

    init(model: WatchModel, open: WatchModel.OpenRound, hole: SeedHole) {
        self.model = model
        self.open = open
        self.hole = hole
        let recorded = open.card.hole(hole.holeNumber)?.score
        _topScore = State(initialValue: Double(EntryGrid.topScore(par: hole.wholePar, recorded: recorded)))
    }

    private var number: Int { hole.holeNumber }
    private var top: Int { EntryGrid.clamp(Int(topScore.rounded())) }

    var body: some View {
        VStack(spacing: 3) {
            strip.frame(height: 28)
            ScoreGrid(hole: hole, recorded: open.card.hole(number), top: top, scroll: scroll, enter: enter)
        }
        .padding(.horizontal, 2)
        .padding(.bottom, 2)
        .ignoresSafeArea(edges: .bottom)
        .focusable()
        .focusEffectDisabled()
        .focused($hasCrown)
        // No haptic from the Crown: on this screen a tap on the wrist means "saved".
        .digitalCrownRotation(
            $topScore,
            from: Double(EntryGrid.firstRow.lowerBound),
            through: Double(EntryGrid.firstRow.upperBound),
            by: 1,
            sensitivity: .low,
            isContinuous: false,
            isHapticFeedbackEnabled: false
        )
        .onAppear { hasCrown = true }
        .navigationTitle("Hole \(number)  \(open.progress.vsParText)")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private var strip: some View {
        if let confirmation = model.confirmation {
            ConfirmationStrip(confirmation: confirmation) { model.undo(confirmation) }
                .task(id: confirmation.id) {
                    #if DEBUG
                    if SampleRound.requested == .saved { return }
                    #endif
                    // One wait, not a repeating timer.
                    try? await Task.sleep(for: .seconds(4))
                    if !Task.isCancelled { model.clearConfirmation(confirmation.id) }
                }
        } else {
            HStack(spacing: 2) {
                StripButton(
                    symbol: open.card.conflicts.isEmpty ? "list.bullet" : "exclamationmark.triangle.fill",
                    tint: open.card.conflicts.isEmpty ? .white : Theme.warning,
                    label: open.card.conflicts.isEmpty ? "All holes" : "All holes, scores to check"
                ) { model.sheet = .holes }
                Spacer(minLength: 0)
                middle
                Spacer(minLength: 0)
                StripButton(symbol: "ellipsis", tint: .white, label: "Other score") {
                    model.sheet = .other(number)
                }
            }
        }
    }

    @ViewBuilder private var middle: some View {
        if open.card.conflicts.contains(where: { $0.hole == number }) {
            Button("Check") { model.sheet = .conflict(number) }
                .buttonStyle(.plain)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.warning)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
                .accessibilityLabel("Watch and phone disagree on this hole. Choose a score.")
        } else {
            Text("Par \(hole.wholePar) · \(hole.wholeYards) yd")
                .font(.footnote)
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .accessibilityLabel("Par \(hole.wholePar), \(hole.wholeYards) yards")
        }
    }

    private func scroll(_ rows: Int) {
        topScore = Double(EntryGrid.clamp(top + rows))
    }

    private func enter(score: Int, putts: Int, fairway: FieldChange) {
        var short = "\(number): \(score) · \(putts)p"
        var spoken = EntryGrid.label(score: score, putts: putts)
        if case .set(let value) = fairway {
            short += value == 1 ? " hit" : " miss"
            spoken = EntryGrid.label(score: score, putts: putts, fairway: value)
        }
        model.record(ScoreEntry(score: .set(score), putts: .set(putts), fairway: fairway),
                     hole: number, short: short, spoken: spoken)
    }
}

struct StripButton: View {
    let symbol: String
    let tint: Color
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 36)
                .frame(maxHeight: .infinity)
                .background(Color.white.opacity(0.14), in: Capsule())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

struct ConfirmationStrip: View {
    let confirmation: WatchModel.Confirmation
    let undo: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(Theme.bright)
                .accessibilityHidden(true)
            Text(confirmation.short)
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .accessibilityLabel("Saved. Hole \(confirmation.hole): \(confirmation.spoken)")
            Spacer(minLength: 0)
            Button(action: undo) {
                Text("Undo")
                    .fontWeight(.semibold)
                    .padding(.horizontal, 10)
                    .frame(maxHeight: .infinity)
                    .background(Color.white.opacity(0.22), in: Capsule())
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .font(.footnote)
    }
}

/// Four scores by three putt counts. Cells fill whatever the screen leaves, by estimate
/// about 50×30 pt on a 40 mm watch, 55×34 on 41 mm, 58×38 on 42 mm and 65×43 on 46 mm.
/// WatchUITests measures the real sizes and fails below 44×28.
struct ScoreGrid: View {
    let hole: SeedHole
    let recorded: HoleScore?
    let top: Int
    let scroll: (Int) -> Void
    let enter: (_ score: Int, _ putts: Int, _ fairway: FieldChange) -> Void

    private static let gap: CGFloat = 3

    var body: some View {
        GeometryReader { space in
            let rows = CGFloat(EntryGrid.rows)
            let height: CGFloat = max(1, (space.size.height - ScoreGrid.gap * (rows - 1)) / rows)
            VStack(spacing: ScoreGrid.gap) {
                ForEach(top..<(top + EntryGrid.rows), id: \.self) { score in
                    HStack(spacing: ScoreGrid.gap) {
                        ForEach(EntryGrid.putts, id: \.self) { putts in
                            ScoreCell(
                                score: score,
                                putts: putts,
                                isPar: score == hole.wholePar,
                                isRecorded: recorded?.score == score && recorded?.putts == putts,
                                hasFairway: hole.hasFairway,
                                rowHeight: Double(height),
                                scroll: scroll,
                                enter: { enter(score, putts, $0) }
                            )
                        }
                    }
                    .frame(height: height)
                }
            }
        }
    }
}

struct ScoreCell: View {
    let score: Int
    let putts: Int
    let isPar: Bool
    let isRecorded: Bool
    let hasFairway: Bool
    let rowHeight: Double
    let scroll: (Int) -> Void
    let enter: (FieldChange) -> Void

    /// Back to nil by itself however the touch ends, including when the system takes it.
    @GestureState private var movement: CGSize?

    private var isPossible: Bool { EntryGrid.isPossible(score: score, putts: putts) }

    private func meaning(_ movement: CGSize) -> CellTouch {
        CellTouch(dx: Double(movement.width), dy: Double(movement.height), rowHeight: rowHeight)
    }

    /// What lifting the finger now would record about the fairway.
    private var preview: String? {
        guard hasFairway, let movement else { return nil }
        switch meaning(movement) {
        case .flickRight: return "Hit"
        case .flickLeft: return "Miss"
        default: return nil
        }
    }

    var body: some View {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(fill)
            .overlay { face }
            .overlay {
                if isRecorded {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Theme.bright, lineWidth: 2)
                }
            }
            .contentShape(Rectangle())
            .gesture(touch)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(EntryGrid.label(score: score, putts: putts))
            .accessibilityAddTraits(isRecorded ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { tap(.keep) }
            .accessibilityActions {
                if hasFairway && isPossible {
                    Button("Fairway hit") { tap(.set(1)) }
                    Button("Fairway missed") { tap(.set(0)) }
                }
            }
            // Last, so that VoiceOver's element is off too, not just the gesture.
            .disabled(!isPossible)
    }

    private var fill: Color {
        if !isPossible { return .white.opacity(0.05) }
        if movement != nil { return .white.opacity(0.35) }
        return isPar ? Theme.brand : .white.opacity(0.16)
    }

    @ViewBuilder private var face: some View {
        if let preview {
            Text(preview).font(.headline)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text("\(score)")
                    .font(.system(size: 20, weight: .bold, design: .rounded))
                Text("\(putts)p")
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .opacity(0.85)
            }
            .monospacedDigit()
            .foregroundStyle(.white.opacity(isPossible ? 1 : 0.3))
            .frame(maxWidth: .infinity)
            .overlay {
                // A hint that the cell can be flicked either way.
                if hasFairway && isPossible {
                    HStack {
                        Image(systemName: "chevron.compact.left")
                        Spacer()
                        Image(systemName: "chevron.compact.right")
                    }
                    .font(.system(size: 10))
                    .foregroundStyle(.white.opacity(0.45))
                    .padding(.horizontal, 2)
                }
            }
        }
    }

    private var touch: some Gesture {
        DragGesture(minimumDistance: 0)
            .updating($movement) { value, state, _ in state = value.translation }
            .onEnded { value in
                let meant = meaning(value.translation)
                if case .scroll(let rows) = meant {
                    scroll(rows)
                } else if let fairway = meant.fairway(applies: hasFairway) {
                    tap(fairway)
                }
            }
    }

    private func tap(_ fairway: FieldChange) {
        if isPossible { enter(fairway) }
    }
}
