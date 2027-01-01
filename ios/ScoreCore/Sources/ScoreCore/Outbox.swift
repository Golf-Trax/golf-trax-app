import Foundation

/// What one side still owes the other (docs/MOBILE.md §5): the newest message, and
/// whether the OS has it. The phone and the watch both use this; only the calls to
/// WatchConnectivity are outside it. Not thread-safe: use it from one queue.
public struct Outbox {
    public struct Parcel: Equatable, Sendable {
        /// Names this attempt, so a late report about an earlier one can be told apart.
        public let ticket: String
        public let message: String
        /// Too big for an application context, so it travels as a file.
        public let isFile: Bool
    }

    public static let largestContext = 50 * 1024

    /// Seconds to wait after each failure in a row. After the last, only a new message or
    /// another reason to send (the other device coming into reach, a restart) tries again.
    public static let retryDelays: [Double] = [5, 30, 120, 600]

    /// Kept after it is sent, for a transfer that fails and for a new watch.
    public private(set) var latest: String?
    private var isDue = false
    private var sending: String?
    private var failures = 0
    private var wasReady = false

    public init() {}

    public mutating func put(_ message: String) {
        latest = message
        resend()
    }

    /// Send the newest message again, if there is one.
    public mutating func resend() {
        isDue = latest != nil
        failures = 0
    }

    /// Whether the other device can be sent anything. When that becomes true it may be a
    /// device that has never had the newest message, so that is sent again.
    public mutating func setReady(_ isReady: Bool) {
        if isReady && !wasReady { resend() }
        wasReady = isReady
    }

    /// The next thing to hand to the OS, or nil. Follow with `finished` or `failed`.
    public mutating func next() -> Parcel? {
        guard isDue, let message = latest else { return nil }
        let parcel = Parcel(ticket: ScoreStore.randomId(), message: message,
                            isFile: message.utf8.count > Outbox.largestContext)
        isDue = false
        sending = parcel.ticket
        return parcel
    }

    public mutating func finished(_ ticket: String) {
        guard ticket == sending else { return }
        sending = nil
        failures = 0
    }

    /// Returns how long to wait before trying `next` again; nil means don't. An attempt
    /// that a newer one replaced (and so cancelled) is no failure.
    ///
    /// `message` is what was being sent, if the caller still has it. An attempt begun
    /// before this process started is known only by that, and is taken up again unless
    /// there has been a newer message since.
    public mutating func failed(_ ticket: String, message: String? = nil) -> Double? {
        if ticket != sending {
            guard latest == nil, let message else { return nil }
            put(message)
        }
        sending = nil
        isDue = true
        failures += 1
        return failures <= Outbox.retryDelays.count ? Outbox.retryDelays[failures - 1] : nil
    }
}

/// Ids of ops in `held` that `other` lacks, in rounds it lists. A round it doesn't list
/// says nothing: each side leaves out old ones.
public func missingOps(from other: [LinkRound], held: [LinkRound]) -> Set<String> {
    var missing = Set<String>()
    for mine in held {
        let theirs = other.filter { sameText($0.seed.id, mine.seed.id) }
        if theirs.isEmpty { continue }
        let known = Set(theirs.flatMap { $0.ops.map { $0.id } })
        missing.formUnion(mine.ops.map { $0.id }.filter { !known.contains($0) })
    }
    return missing
}

/// Decides when to answer a message that lacks ops we hold: once for each gap. Answering
/// every time could go on for ever with a device that can't store them.
public struct GapAnswer {
    private var answered = Set<String>()

    public init() {}

    /// `missing` is the gap in the message that has just arrived.
    public mutating func isDue(_ missing: Set<String>) -> Bool {
        defer { answered = missing }
        return !missing.isSubset(of: answered)
    }
}
