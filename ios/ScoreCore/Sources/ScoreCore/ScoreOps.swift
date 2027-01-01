import Foundation

// Port of src/domain/scoreOps.ts (the reference implementation, docs/MOBILE.md §2–§4).
// conformance/score-vectors.json proves the two agree: change the reference first.

public enum ScoreField: String, CaseIterable, Sendable {
    // In the order the reference lists them; conflicts are reported in this order.
    case score, putts, fairway, done

    public var range: ClosedRange<Int> {
        switch self {
        case .score: return 1...30
        case .putts: return 0...20
        case .fairway: return 0...1
        case .done: return 1...1
        }
    }
}

public struct ScoreOp: Equatable, Sendable {
    public var id: String
    public var round: String
    /// Absolute hole number; 0 only for `done`.
    public var hole: Int
    public var field: ScoreField
    public var value: Int?
    /// Milliseconds. Explicitly 64-bit: `Int` is 32-bit on older Apple Watches.
    public var t: Int64
    public var device: String
    /// Ids of every head for this hole+field when the op was written.
    public var over: [String]

    public init(id: String, round: String, hole: Int, field: ScoreField, value: Int?,
                t: Int64, device: String, over: [String]) {
        self.id = id
        self.round = round
        self.hole = hole
        self.field = field
        self.value = value
        self.t = t
        self.device = device
        self.over = over
    }

    public var json: JSON {
        .object([
            "id": .string(id),
            "round": .string(round),
            "hole": JSON(hole),
            "field": .string(field.rawValue),
            "value": JSON(value),
            "t": .int(t),
            "device": .string(device),
            "over": .array(over.map { JSON.string($0) }),
        ])
    }
}

/// What one tap does to one field.
public enum FieldChange: Equatable, Sendable {
    case keep
    case clear
    case set(Int)
}

/// What one tap records.
public struct ScoreEntry: Equatable, Sendable {
    public var score: FieldChange
    public var putts: FieldChange
    public var fairway: FieldChange

    public init(score: FieldChange = .keep, putts: FieldChange = .keep, fairway: FieldChange = .keep) {
        self.score = score
        self.putts = putts
        self.fairway = fairway
    }

    /// In the order ops are written.
    public var changes: [(field: ScoreField, change: FieldChange)] {
        [(.score, score), (.putts, putts), (.fairway, fairway)]
    }

    /// Whether every value is one an op may carry.
    public var isValid: Bool {
        changes.allSatisfy { item in
            if case .set(let value) = item.change { return item.field.range.contains(value) }
            return true
        }
    }
}

public struct ScoreConflict: Equatable, Sendable {
    public var hole: Int
    public var field: ScoreField
    /// Distinct head values, the one the card shows first.
    public var values: [Int?]
    /// Device that wrote each of `values`.
    public var devices: [String]
}

public struct OpContext {
    public var device: String
    public var now: Int64
    public var newId: () -> String

    public init(device: String, now: Int64, newId: @escaping () -> String) {
        self.device = device
        self.now = now
        self.newId = newId
    }
}

/// 2100-01-01. Bounds `t` so one corrupt op can't leave no valid time after it.
public let maxT: Int64 = 4_102_444_800_000

// MARK: - Strings

/// Byte equality. Swift's `==` treats canonically equivalent strings as equal; JavaScript does not.
func sameText(_ a: String, _ b: String) -> Bool {
    a.utf8.elementsEqual(b.utf8)
}

func sameChoice(_ a: String?, _ b: String?) -> Bool {
    guard let a, let b else { return a == nil && b == nil }
    return sameText(a, b)
}

/// Order by code unit, as JavaScript does. Swift's `<` uses Unicode collation rules instead.
func textPrecedes(_ a: String, _ b: String) -> Bool {
    a.utf16.lexicographicallyPrecedes(b.utf16)
}

private func isLowerHex(_ bytes: ArraySlice<UInt8>) -> Bool {
    bytes.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
}

/// 16 hex digits, or `base-<hole>-<field>`. Checked byte by byte, so a trailing
/// newline cannot slip past the way it does with a regular expression's `$`.
func isOpId(_ text: String) -> Bool {
    let bytes = Array(text.utf8)
    if bytes.count == 16, isLowerHex(bytes[...]) { return true }
    let parts = bytes.split(separator: UInt8(ascii: "-"), omittingEmptySubsequences: false)
    guard parts.count == 3, Array(parts[0]) == Array("base".utf8) else { return false }
    guard (1...2).contains(parts[1].count),
          parts[1].allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return false }
    let field = Array(parts[2])
    return ["score", "putts", "fairway"].contains { Array($0.utf8) == field }
}

func isDeviceId(_ text: String) -> Bool {
    let bytes = Array(text.utf8)
    if bytes == Array("base".utf8) { return true }
    return bytes.count == 10
        && (bytes[0] == UInt8(ascii: "p") || bytes[0] == UInt8(ascii: "w"))
        && bytes[1] == UInt8(ascii: "-")
        && isLowerHex(bytes[2...])
}

// MARK: - Rules

/// A clean copy of an op from outside, or nil if it breaks any rule.
public func parseOp(_ json: JSON, round: String, holeNumbers: [Int]) -> ScoreOp? {
    guard let id = json["id"]?.stringValue, isOpId(id),
          let itsRound = json["round"]?.stringValue, sameText(itsRound, round),
          let device = json["device"]?.stringValue, isDeviceId(device),
          let t = json["t"]?.int64Value, (0...maxT).contains(t),
          let fieldName = json["field"]?.stringValue, let field = ScoreField(rawValue: fieldName),
          let hole = json["hole"]?.intValue else { return nil }
    guard field == .done ? hole == 0 : holeNumbers.contains(hole) else { return nil }

    let value: Int?
    switch json["value"] {
    case .some(.null):
        if field == .done { return nil }
        value = nil
    case .some(let given):
        guard let number = given.intValue, field.range.contains(number) else { return nil }
        value = number
    case .none:
        return nil
    }

    guard let overItems = json["over"]?.arrayValue else { return nil }
    var over: [String] = []
    for item in overItems {
        guard let text = item.stringValue, isOpId(text) else { return nil }
        over.append(text)
    }
    return ScoreOp(id: id, round: round, hole: hole, field: field, value: value,
                   t: t, device: device, over: over)
}

/// Ops in `incoming` that `held` lacks, each id once.
public func freshOps(_ held: [ScoreOp], _ incoming: [ScoreOp]) -> [ScoreOp] {
    var ids = Set(held.map { $0.id })
    return incoming.filter { ids.insert($0.id).inserted }
}

/// Union by id; the copy already held wins.
public func mergeOps(_ held: [ScoreOp], _ incoming: [ScoreOp]) -> [ScoreOp] {
    held + freshOps(held, incoming)
}

/// Ascending by (t, device, id).
public func opPrecedes(_ a: ScoreOp, _ b: ScoreOp) -> Bool {
    if a.t != b.t { return a.t < b.t }
    if !sameText(a.device, b.device) { return textPrecedes(a.device, b.device) }
    return textPrecedes(a.id, b.id)
}

/// Unreplaced ops for one hole+field, winner first.
public func headsOf(_ ops: [ScoreOp], hole: Int, field: ScoreField) -> [ScoreOp] {
    let mine = ops.filter { $0.hole == hole && $0.field == field }
    let replaced = Set(mine.flatMap { $0.over })
    return mine.filter { !replaced.contains($0.id) }.sorted { opPrecedes($1, $0) }
}

/// The value the card shows; nil when cleared or never entered.
public func shownValue(_ ops: [ScoreOp], hole: Int, field: ScoreField) -> Int? {
    headsOf(ops, hole: hole, field: field).first?.value
}

public func isDone(_ ops: [ScoreOp]) -> Bool {
    ops.contains { $0.field == .done }
}

/// Every hole+field where two devices recorded different things unseen by each other.
public func conflictsIn(_ ops: [ScoreOp]) -> [ScoreConflict] {
    var out: [ScoreConflict] = []
    for hole in Set(ops.map { $0.hole }).sorted() {
        for field in ScoreField.allCases {
            var values: [Int?] = []
            var devices: [String] = []
            for head in headsOf(ops, hole: hole, field: field) where !values.contains(head.value) {
                values.append(head.value)
                devices.append(head.device)
            }
            if values.count > 1 {
                out.append(ScoreConflict(hole: hole, field: field, values: values, devices: devices))
            }
        }
    }
    return out
}

private func nextTime(_ ops: [ScoreOp], _ now: Int64) -> Int64 {
    min(maxT, ops.reduce(max(0, now)) { max($0, $1.t + 1) })
}

/// Ops for one tap. A field already showing that value, undisputed, writes nothing;
/// a disputed one always writes, because choosing is how it is settled.
public func enterScore(_ ops: [ScoreOp], round: String, hole: Int, entry: ScoreEntry,
                       context: OpContext) -> [ScoreOp] {
    let t = nextTime(ops, context.now)
    var out: [ScoreOp] = []
    for (field, change) in entry.changes {
        let value: Int?
        switch change {
        case .keep: continue
        case .clear: value = nil
        case .set(let number): value = number
        }
        let heads = headsOf(ops, hole: hole, field: field)
        let alreadyShown = heads.allSatisfy { $0.value == value } && (!heads.isEmpty || value == nil)
        if alreadyShown { continue }
        out.append(ScoreOp(id: context.newId(), round: round, hole: hole, field: field, value: value,
                           t: t, device: context.device,
                           over: heads.map { $0.id }.sorted(by: textPrecedes)))
    }
    return out
}

/// The op that finishes a round, or none if it is already finished.
public func finishRound(_ ops: [ScoreOp], round: String, context: OpContext) -> [ScoreOp] {
    if isDone(ops) { return [] }
    return [ScoreOp(id: context.newId(), round: round, hole: 0, field: .done, value: 1,
                    t: nextTime(ops, context.now), device: context.device, over: [])]
}

// MARK: - The card

public struct HoleScore: Equatable, Sendable {
    public var holeNumber: Int
    public var score: Int?
    public var putts: Int?
    public var fairway: Int?

    /// The entry that puts exactly these values back, for Undo.
    public var restoring: ScoreEntry {
        func change(_ value: Int?) -> FieldChange { value.map { FieldChange.set($0) } ?? .clear }
        return ScoreEntry(score: change(score), putts: change(putts), fairway: change(fairway))
    }
}

public struct Card: Equatable, Sendable {
    public var holes: [HoleScore]
    public var done: Bool
    public var conflicts: [ScoreConflict]

    public init(seed: RoundSeed, ops: [ScoreOp]) {
        holes = seed.holes.map { hole in
            HoleScore(
                holeNumber: hole.holeNumber,
                score: shownValue(ops, hole: hole.holeNumber, field: .score),
                putts: shownValue(ops, hole: hole.holeNumber, field: .putts),
                fairway: shownValue(ops, hole: hole.holeNumber, field: .fairway)
            )
        }
        done = isDone(ops)
        conflicts = conflictsIn(ops)
    }

    public func hole(_ number: Int) -> HoleScore? {
        holes.first { $0.holeNumber == number }
    }

    /// The reply of the test harness's `card` command (docs/MOBILE.md §8).
    public var json: JSON {
        .object([
            "holes": .array(holes.map { hole in
                .object([
                    "holeNumber": JSON(hole.holeNumber),
                    "score": JSON(hole.score),
                    "putts": JSON(hole.putts),
                    "fairway": JSON(hole.fairway),
                ])
            }),
            "done": .bool(done),
            "conflicts": .array(conflicts.map { conflict in
                .object([
                    "hole": JSON(conflict.hole),
                    "field": .string(conflict.field.rawValue),
                    "values": .array(conflict.values.map { JSON($0) }),
                ])
            }),
        ])
    }
}
