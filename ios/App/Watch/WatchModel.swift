import Accessibility
import ScoreCore
import SwiftUI
import WatchKit

/// What the watch is showing. Scores themselves live in `ScoreStore`; this only decides
/// which round and hole are on screen and turns touches into store calls.
@MainActor
final class WatchModel: ObservableObject {
    static let shared = WatchModel()

    struct OpenRound: Equatable {
        var seed: RoundSeed
        var card: Card
        /// nil once every hole has a score.
        var hole: Int?

        var progress: RoundProgress { RoundProgress(seed: seed, card: card) }
    }

    struct FinishedRound: Equatable {
        var courseName: String
        var progress: RoundProgress
        /// The phone has confirmed it holds every score.
        var isOnPhone: Bool
    }

    /// The last tap, shown briefly with Undo.
    struct Confirmation: Equatable {
        var id = UUID()
        var hole: Int
        /// On screen, where there is room for about 14 characters.
        var short: String
        var spoken: String
        var undo: ScoreEntry
    }

    enum Sheet: Identifiable, Equatable {
        case holes
        case other(Int)
        case conflict(Int)

        var id: String {
            switch self {
            case .holes: return "holes"
            case .other(let hole): return "other-\(hole)"
            case .conflict(let hole): return "conflict-\(hole)"
            }
        }
    }

    @Published private(set) var open: OpenRound?
    @Published private(set) var finished: FinishedRound?
    /// Rounds the player can go back to when none is open.
    @Published private(set) var unfinished: [OpenRound] = []
    @Published private(set) var confirmation: Confirmation?
    /// Why the last touch was not saved, until dismissed.
    @Published var problem: String?
    @Published private(set) var storeProblem: String?
    @Published var sheet: Sheet?

    private var store: ScoreStore?
    private var isStarted = false
    /// Messages that could not be stored yet, for example before the first unlock. The OS
    /// gives a file once only, so they wait here.
    private var unstored: [String] = []

    // MARK: Life cycle

    func start() {
        guard !isStarted else { return }
        isStarted = true
        #if DEBUG
        if let sample = SampleRound.requested {
            store = try? sample.makeStore()
            refresh()
            sample.arrange(self)
            return
        }
        #endif
        openStore()
        PhoneLink.shared.onMessage = { [weak self] in self?.receive($0) }
        PhoneLink.shared.activate()
    }

    func becameActive() {
        if store == nil { openStore() }
        let waiting = unstored
        unstored = []
        for text in waiting { receive(text) }
        // Covers a score saved just before the app was stopped. Not done on a background
        // launch: the phone's message caused that, and answering would wake the phone.
        publish()
    }

    private func openStore() {
        do {
            let support = try FileManager.default.url(
                for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            store = try ScoreStore(directory: support.appendingPathComponent("scores", isDirectory: true))
            storeProblem = nil
            refresh()
        } catch {
            // For example before the first unlock after a restart. Never start afresh:
            // the scores are still there.
            storeProblem = "Scores can't be opened yet. Unlock your watch, then open GolfTrax again."
            NSLog("GolfTrax: %@", "\(error)")
        }
    }

    private func publish() {
        #if DEBUG
        if SampleRound.requested != nil { return }
        #endif
        guard let store, !store.rounds.isEmpty else { return }
        PhoneLink.shared.send(store.publish(now: ScoreStore.wallClock()))
    }

    func receive(_ text: String) {
        guard let store else {
            keep(text)
            return
        }
        do {
            // Answer only when it matters: two devices answering every message never stop.
            let receipt = try store.accept(text)
            if receipt.changed { refresh() }
            if receipt.shouldPublish { publish() }
        } catch {
            keep(text)
            NSLog("GolfTrax: phone message not stored: %@", "\(error)")
        }
    }

    private func keep(_ text: String) {
        // Each holds everything, so the last few are plenty.
        unstored = Array((unstored + [text]).suffix(4))
    }

    // MARK: What to show

    private func refresh() {
        guard let store else { return }
        unfinished = store.unfinished.compactMap { held in
            held.seed.map { OpenRound(seed: $0, card: Card(seed: $0, ops: held.ops), hole: nil) }
        }

        guard let held = store.current, let seed = held.seed else {
            open = nil
            finished = nil
            sheet = nil
            confirmation = nil
            return
        }
        let card = Card(seed: seed, ops: held.ops)
        if card.done {
            open = nil
            sheet = nil
            confirmation = nil
            finished = FinishedRound(courseName: seed.courseName,
                                     progress: RoundProgress(seed: seed, card: card),
                                     isOnPhone: held.isOnPhone)
            return
        }
        finished = nil
        if var current = open, current.seed.id == seed.id {
            // The phone scored the hole on screen: move on, as if it had been done here.
            if let hole = current.hole, current.card.hole(hole)?.score == nil, card.hole(hole)?.score != nil {
                current.hole = RoundProgress.nextHole(after: hole, seed: seed, card: card)
            }
            current.card = card
            open = current
        } else {
            sheet = nil
            confirmation = nil
            open = OpenRound(seed: seed, card: card,
                             hole: RoundProgress.openingHole(seed: seed, ops: held.ops))
        }
    }

    /// Go back to a round the phone isn't playing.
    func pick(_ round: OpenRound) {
        store?.pick(round.seed.id)
        refresh()
    }

    func show(hole: Int) {
        open?.hole = hole
        sheet = nil
    }

    func clearConfirmation(_ id: UUID) {
        if confirmation?.id == id { confirmation = nil }
    }

    // MARK: Touches

    /// Record a hole and move to the next. The haptic comes only after the store
    /// returns, which is after the scores are on storage.
    @discardableResult
    func record(_ entry: ScoreEntry, hole: Int, short: String, spoken: String) -> Bool {
        guard let before = open?.card.hole(hole) else { return false }
        guard save(hole: hole, entry: entry) else { return false }
        let old = before.restoring
        let undo = ScoreEntry(
            score: entry.score == .keep ? .keep : old.score,
            putts: entry.putts == .keep ? .keep : old.putts,
            fairway: entry.fairway == .keep ? .keep : old.fairway)
        confirmation = Confirmation(hole: hole, short: short, spoken: spoken, undo: undo)
        if let current = open, current.hole == hole || current.hole == nil {
            open?.hole = RoundProgress.nextHole(after: hole, seed: current.seed, card: current.card)
        }
        AccessibilityNotification.Announcement("Saved. Hole \(hole): \(spoken)").post()
        return true
    }

    /// Ops are never removed, so undoing writes the earlier values back as new ones.
    func undo(_ done: Confirmation) {
        guard save(hole: done.hole, entry: done.undo) else { return }
        confirmation = nil
        open?.hole = done.hole
        AccessibilityNotification.Announcement("Undone. Hole \(done.hole).").post()
    }

    func resolve(_ conflict: ScoreConflict, with value: Int?) {
        _ = save(hole: conflict.hole, entry: conflict.choosing(value))
    }

    private func save(hole: Int, entry: ScoreEntry) -> Bool {
        guard let store, let id = open?.seed.id else { return false }
        do {
            try store.enter(round: id, hole: hole, entry: entry, now: ScoreStore.wallClock())
        } catch {
            reportUnsaved(error)
            return false
        }
        WKInterfaceDevice.current().play(.success)
        problem = nil
        if let card = store.card(id) { open?.card = card }
        publish()
        return true
    }

    func finish() {
        guard let store, let id = open?.seed.id else { return }
        do {
            try store.finish(round: id, now: ScoreStore.wallClock())
        } catch {
            reportUnsaved(error)
            return
        }
        WKInterfaceDevice.current().play(.success)
        refresh()
        publish()
    }

    private func reportUnsaved(_ error: Error) {
        WKInterfaceDevice.current().play(.failure)
        problem = "Not saved. Try that again."
        NSLog("GolfTrax: not saved: %@", "\(error)")
    }
}
