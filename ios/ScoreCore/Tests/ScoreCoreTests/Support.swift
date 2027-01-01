import XCTest
@testable import ScoreCore

func sampleSeed(_ id: String = "round-1", holes: Int = 18, date: String = "2027-01-01T09:00:00.000Z") -> RoundSeed {
    let pars: [Double] = [4, 3, 5, 4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 3, 5, 4, 4]
    return RoundSeed(
        id: id, courseId: "c1", courseName: "Pine “Ridge”", clubName: "Pine", gender: "female",
        teeName: "White", roundLength: holes == 18 ? "18" : "front9", date: date,
        holes: (1...holes).map { SeedHole(holeNumber: $0, par: pars[$0 - 1], handicap: Double($0), yardage: 350) }
    )
}

func phoneMessage(_ rounds: [LinkRound], active: String? = nil, gone: [String] = [], sentAt: Double = 1) -> String {
    PhoneMessage(device: "p-00000001", sentAt: sentAt, active: active, rounds: rounds, gone: gone).json.text
}

class TemporaryDirectoryTestCase: XCTestCase {
    private(set) var directory = URL(fileURLWithPath: "/")

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("scorecore-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: directory)
    }

    func folder(_ name: String) -> URL {
        directory.appendingPathComponent(name, isDirectory: true)
    }
}
