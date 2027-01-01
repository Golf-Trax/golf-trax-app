/// The watch's one-touch grid (docs/MOBILE.md §7), without any UI so it can be tested.
public enum EntryGrid {
    public static let rows = 4
    public static let putts = [1, 2, 3]
    /// The lowest score the top row can show, and the highest.
    public static let firstRow = 1...27

    /// The top row's score: par-1, or whatever brings an unusual recorded score into view.
    public static func topScore(par: Int, recorded: Int?) -> Int {
        let usual = clamp(par - 1)
        guard let recorded, !(usual..<(usual + rows)).contains(recorded) else { return usual }
        return clamp(recorded - 1)
    }

    public static func clamp(_ top: Int) -> Int {
        min(max(top, firstRow.lowerBound), firstRow.upperBound)
    }

    /// At least one stroke has to reach the green.
    public static func isPossible(score: Int, putts: Int) -> Bool {
        putts < score
    }

    /// Accessible name, in the words the phone uses (docs/MOBILE.md §8).
    public static func label(score: Int, putts: Int?, fairway: Int? = nil) -> String {
        var text = "\(score)"
        if let putts { text += ", \(putts) \(putts == 1 ? "putt" : "putts")" }
        if let fairway { text += fairway == 1 ? ", fairway hit" : ", fairway missed" }
        return text
    }
}

/// What a touch on a grid cell meant.
public enum CellTouch: Equatable, Sendable {
    case tap
    case flickRight
    case flickLeft
    /// Mostly vertical: moves the grid by this many rows, records nothing.
    case scroll(Int)

    /// Movement below this is a finger rolling, not a flick.
    public static let threshold = 16.0

    public init(dx: Double, dy: Double, rowHeight: Double) {
        if max(abs(dx), abs(dy)) < CellTouch.threshold {
            self = .tap
        } else if abs(dx) >= abs(dy) {
            self = dx > 0 ? .flickRight : .flickLeft
        } else {
            let rows = max(1, Int((abs(dy) / max(rowHeight, 1)).rounded()))
            self = .scroll(dy < 0 ? rows : -rows)
        }
    }

    /// The fairway change this touch asks for, or nil if it records nothing.
    /// On a hole with no fairway a sideways slide can only have meant the cell.
    public func fairway(applies: Bool) -> FieldChange? {
        switch self {
        case .tap: return .keep
        case .flickRight: return applies ? .set(1) : .keep
        case .flickLeft: return applies ? .set(0) : .keep
        case .scroll: return nil
        }
    }
}

public struct RoundProgress: Equatable, Sendable {
    public var strokes = 0
    public var vsPar = 0
    public var scored = 0
    public var missing: [Int] = []

    public init(seed: RoundSeed, card: Card) {
        for hole in seed.holes {
            if let score = card.hole(hole.holeNumber)?.score {
                strokes += score
                vsPar += score - hole.wholePar
                scored += 1
            } else {
                missing.append(hole.holeNumber)
            }
        }
    }

    /// "E", "+3" or "-2", as `formatVsPar` in round.ts.
    public var vsParText: String {
        vsPar == 0 ? "E" : vsPar > 0 ? "+\(vsPar)" : "\(vsPar)"
    }

    /// The next hole without a score, in playing order, going round to the start.
    public static func nextHole(after hole: Int, seed: RoundSeed, card: Card) -> Int? {
        let numbers = seed.holeNumbers
        let start = numbers.firstIndex(of: hole).map { $0 + 1 } ?? 0
        let order = numbers[start...] + numbers[..<start]
        return order.first { card.hole($0)?.score == nil }
    }

    /// Where to open a round: after the last hole scored by anyone.
    public static func openingHole(seed: RoundSeed, ops: [ScoreOp]) -> Int? {
        let card = Card(seed: seed, ops: ops)
        let latest = ops.filter { $0.field == .score && $0.value != nil }.max(by: opPrecedes)
        guard let latest else { return seed.holeNumbers.first { card.hole($0)?.score == nil } }
        return nextHole(after: latest.hole, seed: seed, card: card)
    }
}

extension ScoreConflict {
    public static func deviceName(_ device: String) -> String {
        device.hasPrefix("w-") ? "Watch" : "Phone"
    }

    /// A head's value in words: "5", "Hit", "None".
    public func text(_ value: Int?) -> String {
        guard let value else { return "None" }
        if field == .fairway { return value == 1 ? "Hit" : "Missed" }
        return "\(value)"
    }

    /// "Watch 5 / Phone 4"
    public var summary: String {
        zip(devices, values)
            .map { "\(ScoreConflict.deviceName($0)) \(text($1))" }
            .joined(separator: " / ")
    }

    /// The entry that settles it on `value`.
    public func choosing(_ value: Int?) -> ScoreEntry {
        let change = value.map { FieldChange.set($0) } ?? .clear
        switch field {
        case .score: return ScoreEntry(score: change)
        case .putts: return ScoreEntry(putts: change)
        case .fairway: return ScoreEntry(fairway: change)
        case .done: return ScoreEntry()
        }
    }
}
