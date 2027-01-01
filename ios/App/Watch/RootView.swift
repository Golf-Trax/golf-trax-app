import ScoreCore
import SwiftUI

enum Theme {
    /// The GolfTrax green, #166534.
    static let brand = Color(red: 0x16 / 255, green: 0x65 / 255, blue: 0x34 / 255)
    /// The flag's green, #22c55e: readable as text on black.
    static let bright = Color(red: 0x22 / 255, green: 0xC5 / 255, blue: 0x5E / 255)
    static let warning = Color.orange
}

struct RootView: View {
    @ObservedObject var model: WatchModel
    @Environment(\.isLuminanceReduced) private var isLuminanceReduced

    private var isDimmed: Bool {
        #if DEBUG
        if SampleRound.requested == .dimmed { return true }
        #endif
        return isLuminanceReduced
    }

    private var showsProblem: Binding<Bool> {
        // A sheet shows the problem itself; an alert can't appear over it.
        Binding(get: { model.problem != nil && model.sheet == nil },
                set: { if !$0 { model.problem = nil } })
    }

    var body: some View {
        Group {
            if isDimmed, let open = model.open {
                DimmedView(open: open)
            } else {
                NavigationStack { screen }
            }
        }
        .sheet(item: $model.sheet) { sheet in
            SheetView(model: model, sheet: sheet)
        }
        .alert(model.problem ?? "", isPresented: showsProblem) {
            Button("OK", role: .cancel) {}
        }
    }

    @ViewBuilder private var screen: some View {
        if let problem = model.storeProblem {
            MessageView(symbol: "lock", title: "Locked", text: problem) {}
        } else if let finished = model.finished {
            FinishedView(model: model, finished: finished)
        } else if let open = model.open {
            if let number = open.hole, let hole = open.seed.hole(number) {
                HoleView(model: model, open: open, hole: hole)
                    .id("\(open.seed.id)/\(number)")
            } else {
                ReviewView(model: model, open: open)
            }
        } else {
            MessageView(symbol: "figure.golf", title: "GolfTrax", text: "Start a round on your phone. It appears here.") {
                UnfinishedRounds(model: model)
            }
        }
    }
}

/// Always-On: two dim lines and nothing that changes while the wrist is down.
struct DimmedView: View {
    let open: WatchModel.OpenRound

    var body: some View {
        VStack(spacing: 4) {
            Text(open.hole.map { "Hole \($0)" } ?? "All scored")
                .font(.title2)
            Text(open.progress.vsParText)
                .font(.system(.largeTitle, design: .rounded))
        }
        .foregroundStyle(.white.opacity(0.5))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.black)
        .accessibilityElement(children: .combine)
    }
}

struct MessageView<Actions: View>: View {
    let symbol: String
    let title: String
    let text: String
    @ViewBuilder let actions: Actions

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Image(systemName: symbol)
                    .font(.system(size: 36))
                    .foregroundStyle(Theme.bright)
                    .accessibilityHidden(true)
                Text(text)
                    .font(.body)
                    .multilineTextAlignment(.center)
                actions
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 8)
        }
        .navigationTitle(title)
    }
}

struct SheetView: View {
    @ObservedObject var model: WatchModel
    let sheet: WatchModel.Sheet

    var body: some View {
        if let open = model.open {
            NavigationStack {
                switch sheet {
                case .holes:
                    HoleListView(model: model, open: open)
                case .other(let number):
                    if let hole = open.seed.hole(number) {
                        OtherEntryView(model: model, hole: hole, recorded: open.card.hole(number))
                    }
                case .conflict(let number):
                    ConflictView(model: model, open: open, hole: number)
                }
            }
        }
    }
}
