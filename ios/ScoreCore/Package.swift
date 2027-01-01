// swift-tools-version: 5.9
import PackageDescription

// The score core shared by the watch app, the iPhone shell and the test harness.
// Foundation only, so `swift test` runs on Linux as well as macOS.
let package = Package(
    name: "ScoreCore",
    platforms: [.iOS(.v16), .watchOS(.v10), .macOS(.v13)],
    products: [
        .library(name: "ScoreCore", targets: ["ScoreCore"]),
        .executable(name: "scorecore", targets: ["CLI"]),
    ],
    targets: [
        .target(name: "ScoreCore"),
        // Not called "scorecore": module names that differ only in case collide on macOS.
        .executableTarget(name: "CLI", dependencies: ["ScoreCore"]),
        .testTarget(name: "ScoreCoreTests", dependencies: ["ScoreCore", "CLI"]),
    ]
)
