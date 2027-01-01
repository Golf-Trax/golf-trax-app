import XCTest
@testable import ScoreCore

final class StoreTests: TemporaryDirectoryTestCase {
    private let round = "round-1"

    private func started(_ name: String = "store", holes: Int = 18) throws -> ScoreStore {
        let store = try ScoreStore(directory: folder(name))
        try store.receive(phoneMessage([LinkRound(seed: sampleSeed(holes: holes), ops: [])], active: round))
        return store
    }

    private func journalBytes(_ name: String = "store") throws -> [UInt8] {
        try XCTUnwrap(DurableFile.read(folder(name).appendingPathComponent("scores.journal")))
    }

    private func write(_ bytes: [UInt8], _ name: String) throws {
        try FileManager.default.createDirectory(at: folder(name), withIntermediateDirectories: true)
        try Data(bytes).write(to: folder(name).appendingPathComponent("scores.journal"))
    }

    func testScoresSurviveReopening() throws {
        let store = try started()
        try store.enter(round: round, hole: 7, entry: ScoreEntry(score: .set(5), putts: .set(2), fairway: .set(0)), now: 1000)
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(reopened.device, store.device)
        XCTAssertEqual(reopened.active, round)
        XCTAssertEqual(reopened.rounds, store.rounds)
        let hole = try XCTUnwrap(reopened.card(round)?.hole(7))
        XCTAssertEqual([hole.score, hole.putts, hole.fairway], [5, 2, 0])
    }

    func testRepeatingATapWritesNothing() throws {
        let store = try started()
        let entry = ScoreEntry(score: .set(5), putts: .set(2))
        XCTAssertEqual(try store.enter(round: round, hole: 1, entry: entry, now: 1).count, 2)
        let length = try journalBytes().count
        XCTAssertEqual(try store.enter(round: round, hole: 1, entry: entry, now: 2).count, 0)
        XCTAssertEqual(try journalBytes().count, length)
    }

    func testBadTapsAreRefused() throws {
        let store = try started(holes: 9)
        XCTAssertThrowsError(try store.enter(round: "other", hole: 1, entry: ScoreEntry(score: .set(4)), now: 1))
        XCTAssertThrowsError(try store.enter(round: round, hole: 10, entry: ScoreEntry(score: .set(4)), now: 1))
        XCTAssertThrowsError(try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(31)), now: 1))
    }

    /// Power can fail at any instant, leaving the file cut at any byte. Whatever the cut,
    /// every tap confirmed before it must be on the card, and the next tap must work.
    func testCutAtEveryByte() throws {
        let store = try started(holes: 9)
        let emptyCard = try XCTUnwrap(store.card(round))
        var confirmed: [(length: Int, card: Card)] = [(try journalBytes().count, emptyCard)]
        for hole in 1...6 {
            try store.enter(round: round, hole: hole,
                            entry: ScoreEntry(score: .set(hole + 2), putts: .set(2), fairway: hole % 2 == 0 ? .set(1) : .keep),
                            now: Int64(hole) * 1000)
            confirmed.append((try journalBytes().count, try XCTUnwrap(store.card(round))))
        }
        try store.finish(round: round, now: 9000)
        let whole = try journalBytes()
        confirmed.append((whole.count, try XCTUnwrap(store.card(round))))
        XCTAssertEqual(confirmed.last?.length, whole.count)

        for cut in 0...whole.count {
            try write(Array(whole[0..<cut]), "cut")
            let survivor = try ScoreStore(directory: folder("cut"))
            let expected = confirmed.last { $0.length <= cut }
            XCTAssertEqual(survivor.card(round), expected?.card, "cut at \(cut)")

            // Syncing is slow, so the next tap is tried at a sample of cuts that
            // includes both sides of every line end.
            let nearLineEnd = confirmed.contains { abs($0.length - cut) <= 1 }
            guard let last = expected, nearLineEnd || cut % 37 == 0 else { continue }
            try survivor.enter(round: round, hole: 9, entry: ScoreEntry(score: .set(8)), now: 20_000)
            let reopened = try ScoreStore(directory: folder("cut"))
            let card = try XCTUnwrap(reopened.card(round))
            XCTAssertEqual(card.hole(9)?.score, 8, "tap after a cut at \(cut)")
            XCTAssertEqual(Array(card.holes.prefix(8)), Array(last.card.holes.prefix(8)), "cut at \(cut)")
        }
    }

    func testGarbageAfterTheLastLineIsCutOff() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(4)), now: 1)
        let good = try journalBytes()
        try write(good + [UInt8](repeating: 0, count: 300), "zeros")
        let survivor = try ScoreStore(directory: folder("zeros"))
        try survivor.enter(round: round, hole: 2, entry: ScoreEntry(score: .set(3)), now: 2)
        XCTAssertEqual(Array(try journalBytes("zeros").prefix(good.count + 1)).last, UInt8(ascii: "{"))
        let card = try XCTUnwrap(try ScoreStore(directory: folder("zeros")).card(round))
        XCTAssertEqual([card.hole(1)?.score, card.hole(2)?.score], [4, 3])
    }

    /// Damage in one line costs that line only.
    func testDamageInTheMiddle() throws {
        let store = try started()
        var ends = [try journalBytes().count]
        for hole in 1...5 {
            try store.enter(round: round, hole: hole, entry: ScoreEntry(score: .set(4)), now: Int64(hole))
            ends.append(try journalBytes().count)
        }
        let good = try journalBytes()
        for line in 1...5 {
            var bad = good
            bad[(ends[line - 1] + ends[line]) / 2] ^= 0x04
            try write(bad, "damaged-\(line)")
            let card = try XCTUnwrap(try ScoreStore(directory: folder("damaged-\(line)")).card(round))
            for hole in 1...5 {
                XCTAssertEqual(card.hole(hole)?.score, hole == line ? nil : 4, "line \(line), hole \(hole)")
            }
        }
    }

    /// Losing the line that holds the round itself must not lose its scores.
    func testScoresOutliveTheirRoundsSeed() throws {
        let store = try started()
        let end = try journalBytes().count
        try store.enter(round: round, hole: 4, entry: ScoreEntry(score: .set(6)), now: 1)
        var bytes = try journalBytes()
        bytes[end - 20] ^= 0x01
        try write(bytes, "damaged")
        let damaged = try ScoreStore(directory: folder("damaged"))
        XCTAssertNil(damaged.card(round))
        try damaged.compact()
        let reopened = try ScoreStore(directory: folder("damaged"))
        try reopened.receive(phoneMessage([LinkRound(seed: sampleSeed(), ops: [])], active: round))
        XCTAssertEqual(reopened.card(round)?.hole(4)?.score, 6)
    }

    func testCompactionKeepsEverything() throws {
        let store = try started()
        for number in 0..<60 {
            try store.enter(round: round, hole: 1 + number % 18, entry: ScoreEntry(score: .set(3 + number % 5)), now: Int64(number))
        }
        let before = store.rounds
        try store.compact()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(9)), now: 99)
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(reopened.device, store.device)
        XCTAssertEqual(reopened.active, round)
        XCTAssertEqual(reopened.rounds, store.rounds)
        XCTAssertEqual(reopened.round(round)?.ops.count, (before.first?.ops.count ?? 0) + 1)
    }

    /// Damage after compaction still costs one tap, not the round.
    func testCompactionKeepsOneLinePerTap() throws {
        let store = try started()
        for hole in 1...5 {
            try store.enter(round: round, hole: hole, entry: ScoreEntry(score: .set(4), putts: .set(2)), now: Int64(hole))
        }
        try store.compact()
        var bytes = try journalBytes()
        XCTAssertEqual(bytes.filter { $0 == 0x0A }.count, 7, "device, round, five taps")
        bytes[bytes.count - 20] ^= 0x01
        try write(bytes, "damaged")
        let card = try XCTUnwrap(try ScoreStore(directory: folder("damaged")).card(round))
        XCTAssertEqual(card.holes.prefix(5).map { $0.score }, [4, 4, 4, 4, nil])
    }

    /// A crash during compaction leaves a part-written temporary file beside the journal.
    func testInterruptedCompactionIsHarmless() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(4)), now: 1)
        let temporary = folder("store").appendingPathComponent("scores.journal.tmp")
        try Data("{\"half".utf8).write(to: temporary)
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(reopened.card(round)?.hole(1)?.score, 4)
        try reopened.compact()
        XCTAssertEqual(try ScoreStore(directory: folder("store")).card(round)?.hole(1)?.score, 4)
    }

    func testAnUnreadableJournalIsNotAnEmptyOne() throws {
        // A directory in the journal's place can't be read, whoever runs the test.
        let path = folder("store").appendingPathComponent("scores.journal", isDirectory: true)
        try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
        XCTAssertThrowsError(try ScoreStore(directory: folder("store")))
    }

    func testMessagesMergeAndRepeat() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1000)
        let phoneOp = ScoreOp(id: "00000000000000aa", round: round, hole: 1, field: .score, value: 4,
                              t: 900, device: "p-00000001", over: [])
        let message = phoneMessage([LinkRound(seed: sampleSeed(), ops: [phoneOp])], active: round)
        XCTAssertTrue(try store.receive(message))
        XCTAssertFalse(try store.receive(message))
        let conflict = try XCTUnwrap(store.card(round)?.conflicts.first)
        XCTAssertEqual(conflict.summary, "Watch 5 / Phone 4")
        try store.enter(round: round, hole: 1, entry: conflict.choosing(4), now: 1001)
        XCTAssertEqual(store.card(round)?.conflicts, [])
        XCTAssertEqual(store.card(round)?.hole(1)?.score, 4)
    }

    func testARoundIsDroppedOnlyWhenThePhoneHasItAll() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1)
        try store.finish(round: round, now: 2)
        let ops = try XCTUnwrap(store.round(round)?.ops)
        try store.receive(phoneMessage([LinkRound(seed: sampleSeed(), ops: [ops[0]])]))
        XCTAssertEqual(store.round(round)?.isOnPhone, false)
        try store.receive(phoneMessage([]))
        XCTAssertEqual(store.round(round)?.isOnPhone, false)
        let finished = LinkRound(seed: sampleSeed(), ops: ops)
        // Safe on the phone, but its card stays up until another round is started,
        // even if the watch app is restarted meanwhile.
        XCTAssertTrue(try store.receive(phoneMessage([finished], sentAt: 2)))
        XCTAssertFalse(try store.receive(phoneMessage([finished], sentAt: 3)), "nothing new")
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(reopened.current?.id, round)
        XCTAssertEqual(reopened.current?.isOnPhone, true)
        let next = LinkRound(seed: sampleSeed("round-2", date: "2027-01-02T09:00:00.000Z"), ops: [])
        let started = phoneMessage([finished, next], active: "round-2", sentAt: 4)
        XCTAssertTrue(try reopened.receive(started))
        XCTAssertNil(reopened.round(round))
        // The phone goes on sending a finished round for days; it must not come back.
        XCTAssertFalse(try reopened.receive(started))
        XCTAssertEqual(try ScoreStore(directory: folder("store")).rounds.map { $0.id }, ["round-2"])
    }

    func testAChangeAfterFinishingIsNotOnThePhoneYet() throws {
        let store = try started()
        try store.finish(round: round, now: 2)
        let ops = try XCTUnwrap(store.round(round)?.ops)
        try store.receive(phoneMessage([LinkRound(seed: sampleSeed(), ops: ops)], sentAt: 2))
        XCTAssertEqual(store.round(round)?.isOnPhone, true)
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(4)), now: 3)
        XCTAssertEqual(store.round(round)?.isOnPhone, false)
    }

    /// A round finished at 2 and then confirmed by the phone.
    private func confirmed(_ name: String) throws -> ScoreStore {
        let store = try started(name)
        try store.finish(round: round, now: 2)
        let finished = LinkRound(seed: sampleSeed(), ops: try XCTUnwrap(store.round(round)?.ops))
        try store.receive(phoneMessage([finished], sentAt: 2))
        XCTAssertEqual(store.round(round)?.isOnPhone, true)
        return store
    }

    /// After a week the phone no longer lists a finished round; that takes nothing back.
    func testSilenceAfterAWeekMeansNothing() throws {
        let week = ScoreStore.phoneListsFinished
        let store = try confirmed("store")
        XCTAssertEqual(try store.accept(phoneMessage([], sentAt: week + 3)), ScoreStore.Receipt())
        XCTAssertEqual(store.round(round)?.isOnPhone, true)
        try store.compact()
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(reopened.round(round)?.isOnPhone, true)
        // So the next round replaces the card.
        try reopened.receive(phoneMessage([], active: "round-2", sentAt: week + 4))
        XCTAssertNil(reopened.round(round))

        // A different phone has never shown that it holds the round.
        let other = try confirmed("other")
        let message = PhoneMessage(device: "p-00000002", sentAt: week + 4, active: "round-2", rounds: [], gone: [])
        XCTAssertTrue(try other.accept(message.json.text).shouldPublish)
        XCTAssertEqual(other.round(round)?.isOnPhone, false)
    }

    /// Within the week, silence means the phone lost the round: it was restored from a
    /// backup, perhaps, and this is the only copy.
    func testSilenceWithinAWeekMeansThePhoneLostIt() throws {
        let store = try confirmed("store")
        let week = ScoreStore.phoneListsFinished
        let restored = phoneMessage([], active: "round-2", sentAt: week + 2)
        let wanted = ScoreStore.Receipt(changed: true, shouldPublish: true)
        XCTAssertEqual(try store.accept(restored), wanted)
        XCTAssertEqual(store.round(round)?.isOnPhone, false)
        guard case .watch(let sent)? = parseMessage(store.publish(now: 9)) else { return XCTFail("not a watch message") }
        XCTAssertTrue(sent.rounds.contains { $0.seed.id == round })
        // Said once, and later silence can't bring the phone's word back.
        XCTAssertFalse(try store.accept(phoneMessage([], active: "round-2", sentAt: week + 3)).shouldPublish)
        XCTAssertEqual(try ScoreStore(directory: folder("store")).round(round)?.isOnPhone, false)
        // Once the phone has it again, it may go.
        let back = LinkRound(seed: sampleSeed(), ops: try XCTUnwrap(store.round(round)?.ops))
        try store.receive(phoneMessage([back], active: "round-2", sentAt: week + 4))
        XCTAssertNil(store.round(round))
    }

    /// The phone lists the round without a score held here, so a message was lost.
    func testAGapIsAnsweredOnce() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1)
        let behind = LinkRound(seed: sampleSeed(), ops: [])
        let answer = ScoreStore.Receipt(changed: false, shouldPublish: true)
        XCTAssertEqual(try store.accept(phoneMessage([behind], active: round, sentAt: 2)), answer)
        XCTAssertEqual(try store.accept(phoneMessage([behind], active: round, sentAt: 3)), ScoreStore.Receipt())
        // A new score is a new gap.
        try store.enter(round: round, hole: 2, entry: ScoreEntry(score: .set(4)), now: 4)
        XCTAssertEqual(try store.accept(phoneMessage([behind], active: round, sentAt: 5)), answer)
        let level = LinkRound(seed: sampleSeed(), ops: try XCTUnwrap(store.round(round)?.ops))
        XCTAssertEqual(try store.accept(phoneMessage([level], active: round, sentAt: 6)), ScoreStore.Receipt())
    }

    /// A finished round the phone never showed it had, and now doesn't list, never got there.
    func testAnUnlistedFinishedRoundIsAGap() throws {
        let store = try started()
        try store.finish(round: round, now: 1000)
        let ids = Set(try XCTUnwrap(store.round(round)?.ops).map { $0.id })
        let week = ScoreStore.phoneListsFinished
        let answer = ScoreStore.Receipt(changed: false, shouldPublish: true)
        XCTAssertEqual(try store.accept(phoneMessage([], active: round, sentAt: 2000)), answer)
        XCTAssertEqual(store.lacking, ids)
        // Once for each gap, as for a round it lists.
        XCTAssertEqual(try store.accept(phoneMessage([], active: round, sentAt: week + 1000)), ScoreStore.Receipt())
        XCTAssertEqual(store.lacking, ids)
        // After a week the phone leaves finished rounds out, so silence says nothing.
        XCTAssertEqual(try store.accept(phoneMessage([], active: round, sentAt: week + 1001)), ScoreStore.Receipt())
        XCTAssertEqual(store.lacking, [])
    }

    func testAnUnlistedUnfinishedRoundIsNoGap() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1)
        XCTAssertEqual(try store.accept(phoneMessage([], active: round, sentAt: 2)), ScoreStore.Receipt())
        XCTAssertEqual(store.lacking, [])
    }

    func testAClockSetBack() throws {
        let hour = ScoreStore.clockCorrection
        let first = LinkRound(seed: sampleSeed("first"), ops: [])
        let second = LinkRound(seed: sampleSeed("second"), ops: [])
        let store = try ScoreStore(directory: folder("store"))
        try store.receive(phoneMessage([first], active: "first", sentAt: 10 * hour))
        // A round never seen before has just been started, whatever the clock says.
        try store.receive(phoneMessage([first, second], active: "second", sentAt: 10 * hour - 5))
        XCTAssertEqual(store.active, "second")
        // Both known: slightly behind is a late delivery, far behind a corrected clock.
        try store.receive(phoneMessage([first, second], active: "first", sentAt: 9 * hour - 5))
        XCTAssertEqual(store.active, "second")
        try store.receive(phoneMessage([first, second], active: "first", sentAt: 9 * hour - 6))
        XCTAssertEqual(store.active, "first")
    }

    func testAnythingElseIsIgnored() throws {
        let store = try started()
        let before = store.rounds
        for text in ["", "hello", "{}", "[1]", store.publish(now: 5)] {
            XCTAssertFalse(try store.receive(text), text)
        }
        XCTAssertEqual(store.rounds, before)
    }

    func testADeletedRoundIsDropped() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1)
        try store.receive(phoneMessage([], gone: [round]))
        XCTAssertNil(store.round(round))
    }

    func testANewerMessageIsKeptAndChangesNothing() throws {
        let store = try started()
        let before = store.rounds
        XCTAssertFalse(try store.receive("{\"v\":2,\"kind\":\"phone\"}"))
        XCTAssertEqual(store.rounds, before)
        let kept = folder("store").appendingPathComponent("newer-message.json")
        XCTAssertNotNil(try DurableFile.read(kept))
        // An updated app that understands it reads it on launch.
        let message = phoneMessage([LinkRound(seed: sampleSeed("round-2"), ops: [])], active: "round-2", sentAt: 5)
        try Data(message.utf8).write(to: kept)
        let updated = try ScoreStore(directory: folder("store"))
        XCTAssertEqual(updated.current?.id, "round-2")
        XCTAssertNil(try DurableFile.read(kept))
    }

    func testPublishIsReadable() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5), putts: .clear), now: 1)
        guard case .watch(let message)? = parseMessage(store.publish(now: 77)) else { return XCTFail("not a watch message") }
        XCTAssertEqual(message.device, store.device)
        XCTAssertEqual(message.sentAt, 77)
        XCTAssertEqual(message.rounds.first?.ops, store.round(round)?.ops)
    }

    func testWhichRoundIsShown() throws {
        let store = try ScoreStore(directory: folder("store"))
        XCTAssertNil(store.current)
        let old = LinkRound(seed: sampleSeed("old", date: "2026-12-31T09:00:00.000Z"), ops: [])
        let new = LinkRound(seed: sampleSeed("new"), ops: [])
        let both = [new, old]
        // None is being played: nothing is shown until the player picks one.
        try store.receive(phoneMessage(both, active: nil, sentAt: 1))
        XCTAssertNil(store.current)
        XCTAssertEqual(store.unfinished.map { $0.id }, ["new", "old"])
        store.pick("new")
        XCTAssertEqual(store.current?.id, "new")
        try store.receive(phoneMessage(both, active: nil, sentAt: 2))
        XCTAssertEqual(store.current?.id, "new", "the phone made no other choice")
        try store.receive(phoneMessage(both, active: "old", sentAt: 3))
        XCTAssertEqual(store.current?.id, "old")
        // Finished, and the phone has no other going: the card stays up, after a restart too.
        try store.finish(round: "old", now: 1)
        try store.receive(phoneMessage(both, active: nil, sentAt: 4))
        XCTAssertNil(store.active)
        XCTAssertEqual(store.current?.id, "old")
        XCTAssertEqual(store.unfinished.map { $0.id }, ["new"])
        XCTAssertEqual(try ScoreStore(directory: folder("store")).current?.id, "old")
        try store.receive(phoneMessage(both, active: "new", sentAt: 5))
        XCTAssertEqual(store.current?.id, "new")
    }

    /// An unfinished round leaves the screen when the phone has none going, not the watch.
    func testNoActiveRoundClearsTheScreenOnly() throws {
        let store = try started()
        try store.enter(round: round, hole: 1, entry: ScoreEntry(score: .set(5)), now: 1)
        XCTAssertTrue(try store.receive(phoneMessage([], active: nil, sentAt: 2)))
        XCTAssertNil(store.active)
        XCTAssertNil(store.current)
        try store.compact()
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertNil(reopened.active)
        reopened.pick(round)
        XCTAssertEqual(reopened.current?.id, round)
        XCTAssertEqual(reopened.card(round)?.hole(1)?.score, 5)
    }

    /// A message that arrives late has no say in which round is being played, so it
    /// can't take a finished card off the screen either.
    func testALateMessageDropsNothing() throws {
        let other = LinkRound(seed: sampleSeed("other"), ops: [])
        let store = try ScoreStore(directory: folder("store"))
        try store.receive(phoneMessage([LinkRound(seed: sampleSeed(), ops: []), other], active: round, sentAt: 10))
        try store.finish(round: round, now: 2)
        let finished = LinkRound(seed: sampleSeed(), ops: try XCTUnwrap(store.round(round)?.ops))
        try store.receive(phoneMessage([finished, other], active: "other", sentAt: 9))
        XCTAssertEqual(store.active, round)
        XCTAssertEqual(store.current?.id, round)
        // Nor can its having none.
        XCTAssertFalse(try store.receive(phoneMessage([finished, other], active: nil, sentAt: 9)))
        XCTAssertEqual(store.active, round)

        // None, said in time, counts; and then that time is the one to compare with.
        try store.receive(phoneMessage([finished, other], active: nil, sentAt: 12))
        XCTAssertNil(store.active)
        let reopened = try ScoreStore(directory: folder("store"))
        XCTAssertFalse(try reopened.receive(phoneMessage([finished, other], active: "other", sentAt: 11)))
        XCTAssertEqual(reopened.current?.id, round)
        try reopened.receive(phoneMessage([finished, other], active: "other", sentAt: 12))
        XCTAssertNil(reopened.round(round))
        XCTAssertEqual(reopened.current?.id, "other")
    }

    /// 18 touches and one to finish, against a target of 25 and 69 today.
    func testAFullRoundTakesNineteenTaps() throws {
        let store = try started()
        let seed = try XCTUnwrap(store.round(round)?.seed)
        var hole = RoundProgress.openingHole(seed: seed, ops: [])
        var taps = 0
        while let current = hole {
            let par = try XCTUnwrap(seed.hole(current)).wholePar
            try store.enter(round: round, hole: current, entry: ScoreEntry(score: .set(par), putts: .set(2)), now: Int64(taps))
            taps += 1
            hole = RoundProgress.nextHole(after: current, seed: seed, card: try XCTUnwrap(store.card(round)))
        }
        try store.finish(round: round, now: 100)
        taps += 1
        let card = try XCTUnwrap(store.card(round))
        XCTAssertTrue(card.done)
        XCTAssertEqual(RoundProgress(seed: seed, card: card).missing, [])
        XCTAssertEqual(RoundProgress(seed: seed, card: card).vsParText, "E")
        XCTAssertEqual(taps, 19)
    }

    func testOpeningHoleFollowsTheLastScore() throws {
        let store = try started()
        let seed = sampleSeed()
        // A shotgun start on the 17th goes round to the 1st.
        for hole in [17, 18] {
            try store.enter(round: round, hole: hole, entry: ScoreEntry(score: .set(4)), now: Int64(hole))
        }
        XCTAssertEqual(RoundProgress.openingHole(seed: seed, ops: try XCTUnwrap(store.round(round)).ops), 1)
    }
}
