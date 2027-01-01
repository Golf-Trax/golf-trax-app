import XCTest

/// Touches on a simulated watch: the only way to know that a flick is told apart from a
/// tap and isn't taken by the system.
final class WatchUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func launch(_ sample: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-GTSample", sample]
        app.launch()
        return app
    }

    private func expectSaved(_ app: XCUIApplication, _ words: String, line: UInt = #line) {
        XCTAssertTrue(app.staticTexts["Saved. Hole 7: \(words)"].waitForExistence(timeout: 5), words, line: line)
    }

    /// Into the log, where `android/e2e/log-pictures.mjs` finds it.
    private func printPicture(_ app: XCUIApplication, _ name: String) {
        var rest = Substring(app.screenshot().pngRepresentation.base64EncodedString())
        while !rest.isEmpty {
            print("PNG \(name) \(rest.prefix(4000))")
            rest = rest.dropFirst(4000)
        }
    }

    func testOneTapRecordsAndUndoRestores() {
        let app = launch("hole")
        XCTAssertTrue(app.buttons["5, 2 putts"].waitForExistence(timeout: 20))
        app.buttons["5, 2 putts"].tap()
        expectSaved(app, "5, 2 putts")
        app.buttons["Undo"].tap()
        XCTAssertTrue(app.staticTexts["Par 4, 402 yards"].waitForExistence(timeout: 5))
    }

    func testFlickRightIsFairwayHit() {
        let app = launch("hole")
        // The left column, where a swipe back would start if there were one.
        XCTAssertTrue(app.buttons["4, 1 putt"].waitForExistence(timeout: 20))
        app.buttons["4, 1 putt"].swipeRight()
        expectSaved(app, "4, 1 putt, fairway hit")
    }

    func testFlickLeftIsFairwayMissed() {
        let app = launch("hole")
        XCTAssertTrue(app.buttons["5, 2 putts"].waitForExistence(timeout: 20))
        app.buttons["5, 2 putts"].swipeLeft()
        expectSaved(app, "5, 2 putts, fairway missed")
    }

    func testImpossibleCellsAndCellSizes() {
        let app = launch("hole")
        XCTAssertTrue(app.buttons["3, 3 putts"].waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["3, 3 putts"].isEnabled)
        let screen = app.frame.size
        for score in 3...6 {
            let size = app.buttons["\(score), 2 putts"].frame.size
            print("CELL SIZE screen \(screen.width)x\(screen.height) pt, score \(score): \(size.width)x\(size.height) pt")
            XCTAssertGreaterThanOrEqual(size.width, 44)
            XCTAssertGreaterThanOrEqual(size.height, 28)
        }
        XCTAssertTrue(app.buttons["6, 3 putts"].isHittable)
    }

    func testFinishing() {
        let app = launch("review")
        XCTAssertTrue(app.buttons["Finish round"].waitForExistence(timeout: 20))
        app.buttons["Finish round"].tap()
        XCTAssertTrue(app.staticTexts["Pine Ridge"].waitForExistence(timeout: 5))
    }

    /// Ending early asks first, and "Keep playing" leaves the round open.
    func testFinishingEarlyAsksFirst() {
        let app = launch("holes")
        let finish = app.buttons["Finish round"]
        let first = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Hole 1, par 4'")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 20))
        // The dialog is the system's, and its buttons can't be found by their words. Touch
        // them where they are on the smallest watch: what follows shows which was hit.
        func touch(height: CGFloat) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: height)).tap()
        }
        func askToFinish() {
            for _ in 0..<15 where !(finish.exists && finish.isHittable) { app.swipeUp() }
            finish.tap()
            XCTAssertTrue(app.staticTexts["12 holes have no score"].waitForExistence(timeout: 5))
        }
        askToFinish()
        printPicture(app, "watch-finish-early")
        print(app.debugDescription)
        touch(height: 0.85) // Keep playing
        XCTAssertTrue(app.staticTexts["12 holes have no score"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(finish.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Pine Ridge"].exists)
        askToFinish()
        touch(height: 0.63) // Finish anyway
        XCTAssertTrue(app.staticTexts["Pine Ridge"].waitForExistence(timeout: 5))
    }
}
