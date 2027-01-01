import ScoreCore
import SwiftUI

/// Anything the grid can't say: a blow-up, a chip-in, a hole in one, or a correction.
struct OtherEntryView: View {
    @ObservedObject var model: WatchModel
    let hole: SeedHole
    let recorded: HoleScore?
    @State private var score: Int
    @State private var putts: Int?
    @State private var fairway: Int?

    init(model: WatchModel, hole: SeedHole, recorded: HoleScore?) {
        self.model = model
        self.hole = hole
        self.recorded = recorded
        _score = State(initialValue: recorded?.score ?? min(hole.wholePar + 3, 30))
        _putts = State(initialValue: recorded?.score == nil ? 2 : recorded?.putts)
        _fairway = State(initialValue: recorded?.fairway)
    }

    private var hasScore: Bool {
        recorded?.score != nil || recorded?.putts != nil || recorded?.fairway != nil
    }

    private var spoken: String {
        EntryGrid.label(score: score, putts: putts, fairway: hole.hasFairway ? fairway : nil)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                if let problem = model.problem {
                    Text(problem).foregroundStyle(Theme.warning)
                }
                NumberRow(title: "Score", value: "\(score)",
                          canLower: score > 1, canRaise: score < 30,
                          lower: lowerScore, raise: { score += 1 })
                NumberRow(title: "Putts", value: putts.map { "\($0)" } ?? "–",
                          canLower: putts != nil, canRaise: (putts ?? -1) + 1 < min(score, 21),
                          lower: { putts = putts == 0 ? nil : putts.map { $0 - 1 } },
                          raise: { putts = (putts ?? -1) + 1 })
                if hole.hasFairway {
                    HStack(spacing: 4) {
                        fairwayChoice("Missed", 0)
                        fairwayChoice("Hit", 1)
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("Fairway")
                }
                Button(action: save) {
                    Text("Save \(score)").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.brand)
                .accessibilityLabel("Save \(spoken)")
                if hasScore {
                    Button("Clear hole", role: .destructive, action: clear)
                }
            }
            .padding(.horizontal, 2)
        }
        .navigationTitle("Hole \(hole.holeNumber)")
    }

    private func fairwayChoice(_ title: String, _ value: Int) -> some View {
        Button {
            fairway = fairway == value ? nil : value
        } label: {
            Text(title)
                .font(.footnote.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: 36)
                .background(fairway == value ? Theme.brand : Color.white.opacity(0.14), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Fairway \(title.lowercased())")
        .accessibilityAddTraits(fairway == value ? .isSelected : [])
    }

    private func lowerScore() {
        score -= 1
        if let putts, putts >= score { self.putts = max(0, score - 1) }
    }

    private func save() {
        func change(_ value: Int?) -> FieldChange { value.map { FieldChange.set($0) } ?? .clear }
        let entry = ScoreEntry(score: .set(score), putts: change(putts),
                               fairway: hole.hasFairway ? change(fairway) : .keep)
        let short = "\(hole.holeNumber): \(score)" + (putts.map { " · \($0)p" } ?? "")
        if model.record(entry, hole: hole.holeNumber, short: short, spoken: spoken) {
            model.sheet = nil
        }
    }

    private func clear() {
        let entry = ScoreEntry(score: .clear, putts: .clear, fairway: .clear)
        if model.record(entry, hole: hole.holeNumber, short: "\(hole.holeNumber): cleared", spoken: "cleared") {
            model.show(hole: hole.holeNumber)
        }
    }
}

struct NumberRow: View {
    let title: String
    let value: String
    let canLower: Bool
    let canRaise: Bool
    let lower: () -> Void
    let raise: () -> Void

    var body: some View {
        HStack {
            step("minus", canLower, lower)
            VStack(spacing: 0) {
                Text(title).font(.caption2).foregroundStyle(.secondary)
                Text(value).font(.system(.title2, design: .rounded).weight(.bold)).monospacedDigit()
            }
            .frame(maxWidth: .infinity)
            step("plus", canRaise, raise)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(value == "–" ? "none" : value)
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: if canRaise { raise() }
            case .decrement: if canLower { lower() }
            @unknown default: break
            }
        }
    }

    private func step(_ symbol: String, _ isEnabled: Bool, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.body.weight(.bold))
                .frame(width: 44, height: 40)
                .background(Color.white.opacity(0.14), in: Capsule())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.4)
    }
}
