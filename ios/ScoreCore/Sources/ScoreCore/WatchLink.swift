import Foundation

// Port of src/domain/watchLink.ts (docs/MOBILE.md §5): building and validating the
// phone⇄watch messages. Each side always sends everything it holds.

public let linkVersion: Int64 = 1

public struct SeedHole: Equatable, Sendable {
    public var holeNumber: Int
    // The reference accepts any finite number here, so these are not integers.
    public var par: Double
    public var handicap: Double
    public var yardage: Double

    public init(holeNumber: Int, par: Double, handicap: Double, yardage: Double) {
        self.holeNumber = holeNumber
        self.par = par
        self.handicap = handicap
        self.yardage = yardage
    }

    /// Par for the screen, kept in a range that cannot break the score grid.
    public var wholePar: Int { Int(min(max(par, 1), 10).rounded()) }
    public var wholeYards: Int { Int(min(max(yardage, 0), 9999).rounded()) }
    /// Fairways are recorded on par 4s and 5s only (`fairwayApplies` in round.ts).
    public var hasFairway: Bool { par >= 4 }
}

/// Everything needed to start or rebuild a round: the card without its scores.
public struct RoundSeed: Equatable, Sendable {
    public var id: String
    public var courseId: String
    public var courseName: String
    public var clubName: String
    public var gender: String
    public var teeName: String
    public var roundLength: String
    public var date: String
    public var holes: [SeedHole]

    public init(id: String, courseId: String, courseName: String, clubName: String, gender: String,
                teeName: String, roundLength: String, date: String, holes: [SeedHole]) {
        self.id = id
        self.courseId = courseId
        self.courseName = courseName
        self.clubName = clubName
        self.gender = gender
        self.teeName = teeName
        self.roundLength = roundLength
        self.date = date
        self.holes = holes
    }

    public var holeNumbers: [Int] { holes.map { $0.holeNumber } }

    public func hole(_ number: Int) -> SeedHole? {
        holes.first { $0.holeNumber == number }
    }

    public var json: JSON {
        .object([
            "id": .string(id),
            "courseId": .string(courseId),
            "courseName": .string(courseName),
            "clubName": .string(clubName),
            "gender": .string(gender),
            "teeName": .string(teeName),
            "roundLength": .string(roundLength),
            "date": .string(date),
            "holes": .array(holes.map { hole in
                .object([
                    "holeNumber": JSON(hole.holeNumber),
                    "par": JSON(number: hole.par),
                    "handicap": JSON(number: hole.handicap),
                    "yardage": JSON(number: hole.yardage),
                ])
            }),
        ])
    }
}

public struct LinkRound: Equatable, Sendable {
    public var seed: RoundSeed
    public var ops: [ScoreOp]

    public init(seed: RoundSeed, ops: [ScoreOp]) {
        self.seed = seed
        self.ops = ops
    }

    public var json: JSON {
        .object(["seed": seed.json, "ops": .array(ops.map { $0.json })])
    }
}

public struct PhoneMessage: Equatable, Sendable {
    public var device: String
    public var sentAt: Double
    public var active: String?
    public var rounds: [LinkRound]
    public var gone: [String]

    public init(device: String, sentAt: Double, active: String?, rounds: [LinkRound], gone: [String]) {
        self.device = device
        self.sentAt = sentAt
        self.active = active
        self.rounds = rounds
        self.gone = gone
    }

    public var json: JSON {
        .object([
            "v": .int(linkVersion),
            "kind": .string("phone"),
            "device": .string(device),
            "sentAt": JSON(number: sentAt),
            "active": active.map { JSON.string($0) } ?? .null,
            "rounds": .array(rounds.map { $0.json }),
            "gone": .array(gone.map { JSON.string($0) }),
        ])
    }
}

public struct WatchMessage: Equatable, Sendable {
    public var device: String
    public var sentAt: Double
    public var rounds: [LinkRound]

    public init(device: String, sentAt: Double, rounds: [LinkRound]) {
        self.device = device
        self.sentAt = sentAt
        self.rounds = rounds
    }

    public var json: JSON {
        .object([
            "v": .int(linkVersion),
            "kind": .string("watch"),
            "device": .string(device),
            "sentAt": JSON(number: sentAt),
            "rounds": .array(rounds.map { $0.json }),
        ])
    }
}

public enum LinkMessage: Equatable, Sendable {
    case phone(PhoneMessage)
    case watch(WatchMessage)
    /// A version this build doesn't know: keep the text so an updated app can read it.
    case newer
}

public func parseSeed(_ json: JSON) -> RoundSeed? {
    guard let id = json["id"]?.stringValue, !id.isEmpty,
          let courseId = json["courseId"]?.stringValue, !courseId.isEmpty,
          let courseName = json["courseName"]?.stringValue,
          let clubName = json["clubName"]?.stringValue,
          let teeName = json["teeName"]?.stringValue,
          let date = json["date"]?.stringValue,
          let gender = json["gender"]?.stringValue, ["male", "female"].contains(gender),
          let roundLength = json["roundLength"]?.stringValue,
          ["front9", "back9", "18"].contains(roundLength),
          let items = json["holes"]?.arrayValue, (1...18).contains(items.count) else { return nil }
    var holes: [SeedHole] = []
    for item in items {
        guard let number = item["holeNumber"]?.intValue, (1...18).contains(number),
              let par = item["par"]?.numberValue, par.isFinite,
              let handicap = item["handicap"]?.numberValue, handicap.isFinite,
              let yardage = item["yardage"]?.numberValue, yardage.isFinite,
              !holes.contains(where: { $0.holeNumber == number }) else { return nil }
        holes.append(SeedHole(holeNumber: number, par: par, handicap: handicap, yardage: yardage))
    }
    return RoundSeed(id: id, courseId: courseId, courseName: courseName, clubName: clubName,
                     gender: gender, teeName: teeName, roundLength: roundLength, date: date, holes: holes)
}

/// A `{seed, ops}` pair; nil if the seed is bad, and without any op that is.
func parseLinkRound(_ json: JSON) -> LinkRound? {
    guard let seed = json["seed"].flatMap(parseSeed) else { return nil }
    let numbers = seed.holeNumbers
    let ops = (json["ops"]?.arrayValue ?? []).compactMap {
        parseOp($0, round: seed.id, holeNumbers: numbers)
    }
    return LinkRound(seed: seed, ops: ops)
}

/// Read a message from the other device. Bad rounds and bad ops are dropped one by
/// one and the rest is still used; nil for anything that isn't a message at all.
public func parseMessage(_ text: String) -> LinkMessage? {
    guard let raw = JSON(parsing: text), raw.objectValue != nil else { return nil }
    guard raw["v"] == JSON.int(linkVersion) else {
        return raw["v"]?.numberValue == nil ? nil : .newer
    }
    guard let device = raw["device"]?.stringValue,
          let roundItems = raw["rounds"]?.arrayValue else { return nil }
    let rounds = roundItems.compactMap(parseLinkRound)
    let sentAt = raw["sentAt"]?.numberValue ?? 0
    switch raw["kind"]?.stringValue {
    case "watch":
        return .watch(WatchMessage(device: device, sentAt: sentAt, rounds: rounds))
    case "phone":
        return .phone(PhoneMessage(
            device: device,
            sentAt: sentAt,
            active: raw["active"]?.stringValue,
            rounds: rounds,
            gone: (raw["gone"]?.arrayValue ?? []).compactMap { $0.stringValue }
        ))
    default:
        return nil
    }
}

/// §5: when the watch may let go of a round it holds.
public func watchMayDrop(round: String, held: [ScoreOp], phone: PhoneMessage) -> Bool {
    if phone.gone.contains(where: { sameText($0, round) }) { return true }
    guard isDone(held) else { return false }
    guard let theirs = phone.rounds.first(where: { sameText($0.seed.id, round) }) else { return false }
    let ids = Set(theirs.ops.map { $0.id })
    return held.allSatisfy { ids.contains($0.id) }
}
