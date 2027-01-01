#if DEBUG
import Foundation
import ScoreCore

/// Screens for screenshots and UI tests: launch with `-GTSample <name>`. Debug builds
/// only; uses a throwaway store and never talks to a phone.
enum SampleRound: String, CaseIterable {
    case waiting, hole, par3, saved, other, holes, conflict, review, confirm, finished, dimmed

    static let requested: SampleRound? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "-GTSample"), flag + 1 < arguments.count else { return nil }
        return SampleRound(rawValue: arguments[flag + 1])
    }()

    private static let roundId = "sample"

    private static let seed: RoundSeed = {
        let pars: [Double] = [4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 3, 4, 5, 4, 4, 3, 5]
        let yards: [Double] = [388, 412, 165, 521, 401, 376, 402, 148, 508, 395, 420, 182, 367, 534, 410, 389, 171, 515]
        return RoundSeed(
            id: roundId, courseId: "sample", courseName: "Pine Ridge", clubName: "Pine Ridge", gender: "male",
            teeName: "White", roundLength: "18", date: "2027-01-01T09:00:00.000Z",
            holes: (0..<18).map {
                SeedHole(holeNumber: $0 + 1, par: pars[$0], handicap: Double($0 + 1), yardage: yards[$0])
            })
    }()

    /// How many holes are already scored.
    private var played: Int {
        switch self {
        case .waiting: return 0
        case .par3: return 7
        case .review, .finished: return 18
        default: return 6
        }
    }

    func makeStore() throws -> ScoreStore {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("sample-\(UUID().uuidString)", isDirectory: true)
        let store = try ScoreStore(directory: directory)
        if self == .waiting { return store }

        var phoneOps: [ScoreOp] = []
        if self == .holes || self == .conflict {
            phoneOps = [ScoreOp(id: "00000000000000aa", round: SampleRound.roundId, hole: 5, field: .score,
                                value: 4, t: 1, device: "p-00000001", over: [])]
        }
        let message = PhoneMessage(device: "p-00000001", sentAt: 1, active: SampleRound.roundId,
                                   rounds: [LinkRound(seed: SampleRound.seed, ops: [])], gone: [])
        try store.receive(message.json.text)
        let over = [1, 0, 1, 0, 1, 0]
        for (index, hole) in SampleRound.seed.holes.prefix(played).enumerated() {
            try store.enter(
                round: SampleRound.roundId, hole: hole.holeNumber,
                entry: ScoreEntry(score: .set(hole.wholePar + over[index % 6]), putts: .set(2),
                                  fairway: hole.hasFairway ? .set(index % 2) : .keep),
                now: Int64(1000 + index))
        }
        if !phoneOps.isEmpty {
            let later = PhoneMessage(device: "p-00000001", sentAt: 2, active: SampleRound.roundId,
                                     rounds: [LinkRound(seed: SampleRound.seed, ops: phoneOps)], gone: [])
            try store.receive(later.json.text)
        }
        return store
    }

    /// Put the requested screen up once the sample round is loaded.
    @MainActor
    func arrange(_ model: WatchModel) {
        switch self {
        case .other: model.sheet = .other(7)
        case .holes, .confirm: model.sheet = .holes
        case .conflict: model.sheet = .conflict(5)
        case .saved:
            model.record(ScoreEntry(score: .set(5), putts: .set(2), fairway: .set(1)), hole: 7,
                         short: "7: 5 · 2p hit", spoken: EntryGrid.label(score: 5, putts: 2, fairway: 1))
        case .finished: model.finish()
        case .waiting, .hole, .par3, .review, .dimmed: break
        }
    }
}
#endif
