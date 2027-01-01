import Foundation

/// A round the watch holds. `seed` is nil only if the journal line that carried it was
/// damaged: the scores are kept, and come back when the phone next sends the round.
public struct HeldRound: Equatable, Sendable {
    public var id: String
    public var seed: RoundSeed?
    public var ops: [ScoreOp]
    /// Finished, and the phone has shown it holds every op here. Kept only to be looked at.
    public var isOnPhone = false

    /// When it was last finished, or nil.
    var finishedAt: Int64? {
        ops.filter { $0.field == .done }.map { $0.t }.max()
    }
}

public enum StoreError: Error, Equatable, CustomStringConvertible {
    case unknownRound
    case unknownHole
    case invalidValue

    public var description: String {
        switch self {
        case .unknownRound: return "unknown round"
        case .unknownHole: return "unknown hole"
        case .invalidValue: return "invalid value"
        }
    }
}

/// One journal line: everything that changes together. Also used in memory, so what is
/// loaded after a crash goes through the same code as what was applied before it.
struct StoreRecord {
    enum Active {
        case unchanged
        /// nil when the phone says no round is being played.
        case set(String?, sentAt: Double)
    }

    var device: String?
    var drop: [String] = []
    var rounds: [LinkRound] = []
    var ops: [ScoreOp] = []
    var onPhone: [String] = []
    var notOnPhone: [String] = []
    /// The phone the last message came from, when that changes.
    var phone: String?
    var active = Active.unchanged

    var isEmpty: Bool {
        if case .set = active { return false }
        return device == nil && phone == nil && drop.isEmpty && rounds.isEmpty && ops.isEmpty
            && onPhone.isEmpty && notOnPhone.isEmpty
    }

    var json: JSON {
        var members: [String: JSON] = [:]
        if let device { members["device"] = .string(device) }
        if !drop.isEmpty { members["drop"] = .array(drop.map { JSON.string($0) }) }
        if !rounds.isEmpty { members["rounds"] = .array(rounds.map { $0.json }) }
        if !ops.isEmpty { members["ops"] = .array(ops.map { $0.json }) }
        if !onPhone.isEmpty { members["onPhone"] = .array(onPhone.map { JSON.string($0) }) }
        if !notOnPhone.isEmpty { members["notOnPhone"] = .array(notOnPhone.map { JSON.string($0) }) }
        if let phone { members["phone"] = .string(phone) }
        if case .set(let id, let sentAt) = active {
            members["active"] = id.map { JSON.string($0) } ?? .null
            members["activeAt"] = JSON(number: sentAt)
        }
        return .object(members)
    }

    init() {}

    init?(json: JSON) {
        guard json.objectValue != nil else { return nil }
        if let id = json["device"]?.stringValue, isDeviceId(id) { device = id }
        drop = (json["drop"]?.arrayValue ?? []).compactMap { $0.stringValue }
        rounds = (json["rounds"]?.arrayValue ?? []).compactMap(parseLinkRound)
        ops = (json["ops"]?.arrayValue ?? []).compactMap { item in
            // Checked against the seed's own holes once the seed is known.
            guard let round = item["round"]?.stringValue else { return nil }
            return parseOp(item, round: round, holeNumbers: Array(1...18))
        }
        onPhone = (json["onPhone"]?.arrayValue ?? []).compactMap { $0.stringValue }
        notOnPhone = (json["notOnPhone"]?.arrayValue ?? []).compactMap { $0.stringValue }
        phone = json["phone"]?.stringValue
        if let sentAt = json["activeAt"] {
            active = .set(json["active"]?.stringValue, sentAt: sentAt.numberValue ?? 0)
        }
    }
}

struct StoreState {
    var device: String?
    var rounds: [HeldRound] = []
    /// The phone the last message came from.
    var phone: String?
    var active: String?
    var activeAt = -Double.infinity

    func index(of id: String) -> Int? {
        rounds.firstIndex { sameText($0.id, id) }
    }

    /// The round to show: the one the player picked, else the one the phone says is being
    /// played. With none, the last one finished stays up until another starts.
    func current(picked: String?) -> HeldRound? {
        for id in [picked, active] {
            if let id, let index = index(of: id), rounds[index].seed != nil { return rounds[index] }
        }
        guard active == nil else { return nil }
        return rounds.filter { $0.seed != nil && isDone($0.ops) }
            .max { ($0.finishedAt ?? 0) < ($1.finishedAt ?? 0) }
    }

    mutating func apply(_ record: StoreRecord) {
        if let id = record.device { device = id }
        for id in record.drop {
            rounds.removeAll { sameText($0.id, id) }
        }
        for incoming in record.rounds {
            if let index = index(of: incoming.seed.id) {
                if rounds[index].seed == nil {
                    rounds[index].seed = incoming.seed
                    let numbers = incoming.seed.holeNumbers
                    rounds[index].ops.removeAll { $0.field != .done && !numbers.contains($0.hole) }
                }
                rounds[index].ops = mergeOps(rounds[index].ops, incoming.ops)
            } else {
                rounds.append(HeldRound(id: incoming.seed.id, seed: incoming.seed,
                                        ops: mergeOps([], incoming.ops)))
            }
        }
        for op in record.ops {
            if let index = index(of: op.round) {
                rounds[index].ops = mergeOps(rounds[index].ops, [op])
                rounds[index].isOnPhone = false
            } else {
                rounds.append(HeldRound(id: op.round, seed: nil, ops: [op]))
            }
        }
        for id in record.onPhone {
            if let index = index(of: id) { rounds[index].isOnPhone = true }
        }
        for id in record.notOnPhone {
            if let index = index(of: id) { rounds[index].isOnPhone = false }
        }
        if let id = record.phone { phone = id }
        if case .set(let id, let sentAt) = record.active {
            active = id
            activeAt = sentAt
        }
    }
}

/// The watch's scores. Every change is on storage before the call that made it returns.
/// Not thread-safe: the app uses it on the main thread only.
public final class ScoreStore {
    private let journal: Journal
    private let newerMessage: URL
    private let newId: () -> String
    private var state: StoreState
    private var gapAnswer = GapAnswer()
    private var picked: String?
    private var compactAbove = ScoreStore.smallestCompaction
    private static let smallestCompaction = 131_072

    /// How long the phone lists a finished round (§5), in milliseconds.
    static let phoneListsFinished = 7.0 * 86_400_000
    /// A message this far behind the last is from a corrected clock, not a late delivery.
    static let clockCorrection = 3_600_000.0

    public let device: String

    /// Ids of ops held here that the latest phone message shows the phone does not have.
    /// nil until a message arrives; not kept across restarts.
    public private(set) var lacking: Set<String>?

    /// `newDevice` is used, if given, when the store has no device id yet.
    public init(directory: URL, newDevice: String? = nil,
                newId: @escaping () -> String = ScoreStore.randomId) throws {
        self.newId = newId
        newerMessage = directory.appendingPathComponent("newer-message.json")
        try DurableFile.createDirectory(directory)
        let journal = try Journal(url: directory.appendingPathComponent("scores.journal"))
        var loaded = StoreState()
        for payload in journal.loaded {
            if let json = JSON(parsing: payload), let record = StoreRecord(json: json) {
                loaded.apply(record)
            }
        }
        journal.forgetLoaded()

        if let known = loaded.device {
            device = known
        } else {
            let minted = newDevice ?? ScoreStore.randomDevice()
            var record = StoreRecord()
            record.device = minted
            try journal.append(record.json.text)
            loaded.apply(record)
            device = minted
        }
        self.journal = journal
        state = loaded
        readKeptMessage()
    }

    // MARK: Reading

    public var rounds: [HeldRound] { state.rounds }

    /// The round the phone says is being played, if any.
    public var active: String? { state.active }

    public func round(_ id: String) -> HeldRound? {
        state.index(of: id).map { state.rounds[$0] }
    }

    public func card(_ id: String) -> Card? {
        guard let held = round(id), let seed = held.seed else { return nil }
        return Card(seed: seed, ops: held.ops)
    }

    /// The round to show, or nil when there is none.
    public var current: HeldRound? { state.current(picked: picked) }

    /// Rounds without a finish. Scores are never dropped for being old, so the player must
    /// be able to reach these.
    public var unfinished: [HeldRound] {
        state.rounds.filter { $0.seed != nil && !isDone($0.ops) }
    }

    /// Show a round over the phone's choice, until the phone makes another or the app restarts.
    public func pick(_ id: String) {
        picked = id
    }

    /// Everything held, as the one message the phone needs.
    public func publish(now: Int64) -> String {
        let rounds = state.rounds.compactMap { held in
            held.seed.map { LinkRound(seed: $0, ops: held.ops) }
        }
        return WatchMessage(device: device, sentAt: Double(now), rounds: rounds).json.text
    }

    // MARK: Changing

    /// Take in a phone message. Returns whether anything held here changed. Anything that
    /// isn't one changes nothing. A finished round the phone has in full stays, to be
    /// looked at, until another is being played.
    @discardableResult
    public func receive(_ text: String) throws -> Bool {
        try accept(text).changed
    }

    public struct Receipt: Equatable, Sendable {
        public var changed = false
        /// The phone should be told what is held here: something changed, or the message
        /// lacks scores this watch holds, for the first time.
        public var shouldPublish = false
    }

    /// `receive`, and whether the phone is owed an answer.
    public func accept(_ text: String) throws -> Receipt {
        switch parseMessage(text) {
        case .phone(let message):
            let changed = try receive(message)
            let missing = opsMissing(from: message)
            lacking = missing
            let hasGap = gapAnswer.isDue(missing)
            return Receipt(changed: changed, shouldPublish: changed || hasGap)
        case .newer:
            try DurableFile.replace(newerMessage, with: Array(text.utf8))
            return Receipt()
        case .watch, .none:
            return Receipt()
        }
    }

    /// The round being played once `message` is taken in. A large message travels as a
    /// file and can arrive after a newer small one; then it has no say, and neither does
    /// its having none. Much further behind, it is from a clock that was put right.
    private func activeRound(after message: PhoneMessage) -> String? {
        // New to this watch, so the player has just started it, whatever the clocks say.
        if let id = message.active, state.index(of: id) == nil { return id }
        let isLate = message.sentAt < state.activeAt
            && message.sentAt >= state.activeAt - ScoreStore.clockCorrection
        return isLate ? state.active : message.active
    }

    /// A round the phone had and now leaves out. It lists finished rounds for a week, so
    /// until then silence means it lost the round, as one restored from a backup does.
    private func isPastListing(_ held: HeldRound, sentAt: Double) -> Bool {
        guard let done = held.finishedAt else { return false }
        return sentAt - Double(done) > ScoreStore.phoneListsFinished
    }

    /// What is held here and not in `message`, in rounds where that means the phone lacks
    /// it: those it lists, and those it ought to, finished within the week.
    private func opsMissing(from message: PhoneMessage) -> Set<String> {
        var held: [LinkRound] = []
        var unlisted = Set<String>()
        for round in state.rounds {
            guard let seed = round.seed else { continue }
            if message.rounds.contains(where: { sameText($0.seed.id, round.id) }) {
                held.append(LinkRound(seed: seed, ops: round.ops))
            } else if round.finishedAt != nil, !isPastListing(round, sentAt: message.sentAt) {
                unlisted.formUnion(round.ops.map { $0.id })
            }
        }
        return missingOps(from: message.rounds, held: held).union(unlisted)
    }

    private func receive(_ message: PhoneMessage) throws -> Bool {
        var record = StoreRecord()
        for incoming in message.rounds {
            let held = round(incoming.seed.id)
            let known = held?.seed
                ?? record.rounds.first(where: { sameText($0.seed.id, incoming.seed.id) })?.seed
                ?? incoming.seed
            // The holes are fixed when the round is first seen; a later list can't add any.
            let numbers = known.holeNumbers
            let ops = incoming.ops.filter { $0.field == .done || numbers.contains($0.hole) }
            if let held, held.seed != nil {
                let already = held.ops + record.ops.filter { sameText($0.round, held.id) }
                record.ops += freshOps(already, ops)
            } else if let index = record.rounds.firstIndex(where: { sameText($0.seed.id, incoming.seed.id) }) {
                record.rounds[index].ops = mergeOps(record.rounds[index].ops, ops)
            } else {
                record.rounds.append(LinkRound(seed: known, ops: ops))
            }
        }
        let active = activeRound(after: message)
        let isNewChoice = !sameChoice(active, state.active)
        if state.phone == nil || isNewChoice {
            record.active = .set(active, sentAt: message.sentAt.isFinite ? message.sentAt : 0)
        }
        let isSamePhone = state.phone.map { sameText($0, message.device) } ?? false
        if !isSamePhone { record.phone = message.device }

        var next = state
        next.apply(record)
        for held in next.rounds {
            let before = round(held.id)
            let isGone = message.gone.contains { sameText($0, held.id) }
            let isListed = message.rounds.contains { sameText($0.seed.id, held.id) }
            let wasOnPhone = before?.isOnPhone ?? false
            let isOnPhone = watchMayDrop(round: held.id, held: held.ops, phone: message)
                || (!isListed && isSamePhone && wasOnPhone && isPastListing(held, sentAt: message.sentAt))
            let isAnotherActive = active.map { !sameText($0, held.id) } ?? false
            if isGone || (isOnPhone && (before == nil || isAnotherActive)) {
                record.rounds.removeAll { sameText($0.seed.id, held.id) }
                record.ops.removeAll { sameText($0.round, held.id) }
                if before != nil { record.drop.append(held.id) }
            } else if isOnPhone && !held.isOnPhone {
                record.onPhone.append(held.id)
            } else if !isOnPhone && held.isOnPhone {
                record.notOnPhone.append(held.id)
            }
        }
        if record.isEmpty { return false }
        try commit(record)
        if isNewChoice { picked = nil }
        return true
    }

    /// Record one tap. Returns the ops written (none if the card already showed it).
    @discardableResult
    public func enter(round id: String, hole: Int, entry: ScoreEntry, now: Int64) throws -> [ScoreOp] {
        guard let held = round(id), let seed = held.seed else { throw StoreError.unknownRound }
        guard seed.hole(hole) != nil else { throw StoreError.unknownHole }
        guard entry.isValid else { throw StoreError.invalidValue }
        let ops = enterScore(held.ops, round: held.id, hole: hole, entry: entry, context: context(held, now))
        return try commit(ops)
    }

    @discardableResult
    public func finish(round id: String, now: Int64) throws -> [ScoreOp] {
        guard let held = round(id), held.seed != nil else { throw StoreError.unknownRound }
        return try commit(finishRound(held.ops, round: held.id, context: context(held, now)))
    }

    private func context(_ held: HeldRound, _ now: Int64) -> OpContext {
        // An id used twice would make the second op look like one already held.
        var used = Set(held.ops.map { $0.id })
        let newId = self.newId
        return OpContext(device: device, now: now) {
            var id = newId()
            while !used.insert(id).inserted { id = newId() }
            return id
        }
    }

    private func commit(_ ops: [ScoreOp]) throws -> [ScoreOp] {
        if ops.isEmpty { return [] }
        var record = StoreRecord()
        record.ops = ops
        try commit(record)
        return ops
    }

    private func commit(_ record: StoreRecord) throws {
        try journal.append(record.json.text)
        state.apply(record)
        if !record.drop.isEmpty || journal.length > compactAbove {
            // The change is already safe, so failing to tidy up is not an error.
            try? compact()
        }
    }

    /// Rewrite the journal as just what is held now.
    func compact() throws {
        var header = StoreRecord()
        header.device = device
        header.phone = state.phone
        if state.activeAt.isFinite {
            header.active = .set(state.active, sentAt: state.activeAt)
        }
        var payloads = [header.json.text]
        for held in state.rounds {
            if let seed = held.seed {
                var record = StoreRecord()
                record.rounds = [LinkRound(seed: seed, ops: [])]
                payloads.append(record.json.text)
            }
            // Still one line per tap, so later damage costs no more than it did before.
            var tap = StoreRecord()
            for op in held.ops {
                if let first = tap.ops.first, first.t != op.t || first.device != op.device {
                    payloads.append(tap.json.text)
                    tap.ops = []
                }
                tap.ops.append(op)
            }
            if !tap.ops.isEmpty { payloads.append(tap.json.text) }
            if held.isOnPhone {
                // After the ops, each of which takes this back.
                var record = StoreRecord()
                record.onPhone = [held.id]
                payloads.append(record.json.text)
            }
        }
        try journal.compact(to: payloads)
        compactAbove = max(ScoreStore.smallestCompaction, journal.length * 4)
    }

    /// An app update may understand a message the previous version had to set aside.
    private func readKeptMessage() {
        guard let bytes = try? DurableFile.read(newerMessage) else { return }
        let text = String(decoding: bytes, as: UTF8.self)
        if case .newer? = parseMessage(text) { return }
        do {
            try receive(text)
            try DurableFile.remove(newerMessage)
        } catch {
            // Still there for the next launch.
        }
    }

    // MARK: Identifiers

    /// 16 random hex digits. Swift's system generator is cryptographically secure.
    public static func randomId() -> String {
        paddedHex(UInt64.random(in: .min ... .max), digits: 16)
    }

    static func randomDevice() -> String {
        "w-" + paddedHex(UInt64(UInt32.random(in: .min ... .max)), digits: 8)
    }

    public static func wallClock() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000).rounded())
    }
}
