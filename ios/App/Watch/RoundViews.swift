import ScoreCore
import SwiftUI

struct HoleListView: View {
    @ObservedObject var model: WatchModel
    let open: WatchModel.OpenRound

    var body: some View {
        List {
            ForEach(open.seed.holes, id: \.holeNumber) { hole in
                let conflicts = open.card.conflicts.filter { $0.hole == hole.holeNumber }
                if conflicts.isEmpty {
                    Button { model.show(hole: hole.holeNumber) } label: { row(hole) }
                } else {
                    NavigationLink {
                        ConflictView(model: model, open: open, hole: hole.holeNumber)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            row(hole)
                            ForEach(conflicts, id: \.field) { conflict in
                                Label(conflict.summary, systemImage: "exclamationmark.triangle.fill")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.warning)
                            }
                        }
                    }
                }
            }
            FinishButton(model: model, missing: open.progress.missing.count)
                .listRowBackground(Color.clear)
        }
        .navigationTitle("\(open.progress.vsParText) (\(open.progress.strokes))")
    }

    private func row(_ hole: SeedHole) -> some View {
        let entry = open.card.hole(hole.holeNumber)
        return HStack {
            Text("\(hole.holeNumber)").font(.headline).monospacedDigit().frame(width: 26, alignment: .leading)
            Text("Par \(hole.wholePar)").font(.caption).foregroundStyle(.secondary)
            Spacer()
            Text(entry?.score.map { "\($0)" } ?? "–").font(.headline)
            if let putts = entry?.putts {
                Text("\(putts)p").font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Hole \(hole.holeNumber), par \(hole.wholePar), " + (entry?.score.map {
            EntryGrid.label(score: $0, putts: entry?.putts, fairway: entry?.fairway)
        } ?? "no score"))
    }
}

/// Both values of everything two devices disagree on. Choosing settles it everywhere.
struct ConflictView: View {
    @ObservedObject var model: WatchModel
    let open: WatchModel.OpenRound
    let hole: Int
    @Environment(\.dismiss) private var dismiss

    private var conflicts: [ScoreConflict] {
        // From the model, not `open`: this view stays up while choices are made.
        (model.open?.card.conflicts ?? []).filter { $0.hole == hole }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if let problem = model.problem {
                    Text(problem).foregroundStyle(Theme.warning)
                }
                ForEach(conflicts, id: \.field) { conflict in
                    Text(title(conflict.field)).font(.headline)
                    ForEach(Array(conflict.values.enumerated()), id: \.offset) { index, value in
                        Button {
                            model.resolve(conflict, with: value)
                            if conflicts.isEmpty { dismiss() }
                        } label: {
                            HStack {
                                Text(ScoreConflict.deviceName(conflict.devices[index]))
                                Spacer()
                                Text(conflict.text(value)).font(.title3.weight(.bold)).monospacedDigit()
                            }
                        }
                        .accessibilityLabel(
                            "\(title(conflict.field)): \(ScoreConflict.deviceName(conflict.devices[index])) said \(conflict.text(value))")
                    }
                }
            }
        }
        .navigationTitle("Hole \(hole)")
    }

    private func title(_ field: ScoreField) -> String {
        switch field {
        case .score: return "Score"
        case .putts: return "Putts"
        case .fairway: return "Fairway"
        case .done: return "Finished"
        }
    }
}

struct FinishButton: View {
    @ObservedObject var model: WatchModel
    let missing: Int
    @State private var isConfirming = false

    var body: some View {
        Button {
            if missing > 0 { isConfirming = true } else { model.finish() }
        } label: {
            Text("Finish round").frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(Theme.brand)
        .confirmationDialog(
            missing == 1 ? "1 hole has no score" : "\(missing) holes have no score",
            isPresented: $isConfirming,
            titleVisibility: .visible
        ) {
            Button("Finish anyway", role: .destructive) { model.finish() }
            Button("Keep playing", role: .cancel) {}
        }
        .onAppear {
            #if DEBUG
            if SampleRound.requested == .confirm { isConfirming = true }
            #endif
        }
    }
}

/// Every hole is scored: one touch ends the round.
struct ReviewView: View {
    @ObservedObject var model: WatchModel
    let open: WatchModel.OpenRound

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                if let confirmation = model.confirmation {
                    ConfirmationStrip(confirmation: confirmation) { model.undo(confirmation) }
                        .frame(height: 28)
                }
                TotalView(progress: open.progress)
                FinishButton(model: model, missing: open.progress.missing.count)
                Button { model.sheet = .holes } label: {
                    Text(open.card.conflicts.isEmpty ? "All holes" : "Scores to check")
                        .frame(maxWidth: .infinity)
                }
                .tint(open.card.conflicts.isEmpty ? nil : Theme.warning)
            }
            .padding(.horizontal, 2)
        }
        .navigationTitle("All scored")
    }
}

struct FinishedView: View {
    @ObservedObject var model: WatchModel
    let finished: WatchModel.FinishedRound

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Text(finished.courseName)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                TotalView(progress: finished.progress)
                Label(
                    finished.isOnPhone ? "On your phone" : "Saved here. Goes to your phone when it's near.",
                    systemImage: finished.isOnPhone ? "iphone" : "applewatch"
                )
                .font(.footnote)
                UnfinishedRounds(model: model)
            }
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("Finished")
    }
}

/// Buttons back to rounds that have no finish. Shown only when no round is open.
struct UnfinishedRounds: View {
    @ObservedObject var model: WatchModel

    var body: some View {
        ForEach(model.unfinished, id: \.seed.id) { round in
            Button { model.pick(round) } label: {
                VStack(alignment: .leading, spacing: 0) {
                    Text(round.seed.courseName).lineLimit(1)
                    Text("\(round.progress.scored) holes scored")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

struct TotalView: View {
    let progress: RoundProgress

    var body: some View {
        VStack(spacing: 0) {
            Text(progress.vsParText)
                .font(.system(size: 44, weight: .bold, design: .rounded))
                .foregroundStyle(Theme.bright)
            Text("\(progress.strokes) strokes, \(progress.scored) holes")
                .font(.footnote)
        }
        .accessibilityElement(children: .combine)
    }
}
