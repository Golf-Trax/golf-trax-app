@testable import App
import Capacitor
import WebKit
import XCTest

/// Runs inside the real app, so the plugins are called the way JavaScript calls them.
@MainActor
final class AppTests: XCTestCase {
    private func find(_ controller: UIViewController?) -> BridgeViewController? {
        guard let controller else { return nil }
        if let found = controller as? BridgeViewController { return found }
        for child in controller.children {
            if let found = find(child) { return found }
        }
        return find(controller.presentedViewController)
    }

    private func loadedWebView() async throws -> WKWebView {
        for _ in 0..<150 {
            for scene in UIApplication.shared.connectedScenes {
                for window in (scene as? UIWindowScene)?.windows ?? [] {
                    if let webView = find(window.rootViewController)?.webView,
                       webView.url != nil, !webView.isLoading {
                        return webView
                    }
                }
            }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTFail("the web app did not load")
        throw CocoaError(.featureUnsupported)
    }

    private func call(_ plugin: String, _ method: String, _ options: [String: Any] = [:]) async throws -> [String: Any] {
        let webView = try await loadedWebView()
        let result = try await webView.callAsyncJavaScript(
            "return (await window.Capacitor.nativePromise(plugin, method, options)) || {}",
            arguments: ["plugin": plugin, "method": method, "options": options],
            in: nil, contentWorld: .page)
        return try XCTUnwrap(result as? [String: Any])
    }

    func testVaultFromJavaScript() async throws {
        let id = "app-tests-\(UUID().uuidString)"
        let text = "{\"note\":\"“é” ⛳️\"}"
        _ = try await call("Vault", "put", ["id": id, "text": text])
        let saved = try await call("Vault", "all")
        let items = try XCTUnwrap(saved["items"] as? [[String: String]])
        XCTAssertEqual(items.first { $0["id"] == id }?["text"], text)
        _ = try await call("Vault", "remove", ["id": id])
        let emptied = try await call("Vault", "all")
        let left = try XCTUnwrap(emptied["items"] as? [[String: String]])
        XCTAssertFalse(left.contains { $0["id"] == id })
    }

    func testWatchBridgeFromJavaScript() async throws {
        let status = try await call("WatchBridge", "status")
        XCTAssertEqual(Set(status.keys), ["supported", "paired", "appInstalled", "reachable"])
        let waiting = try await call("WatchBridge", "pending")
        XCTAssertNotNil(waiting["messages"] as? [Any])
        _ = try await call("WatchBridge", "done", ["ids": ["never-there"]])
    }

    func testWhatIsInsideTheApp() throws {
        let app = Bundle.main
        XCTAssertEqual(app.bundleIdentifier, "app.golftrax")
        XCTAssertNotNil(app.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
        XCTAssertEqual(app.infoDictionary?["UISupportedInterfaceOrientations"] as? [String], ["UIInterfaceOrientationPortrait"])
        let watch = try XCTUnwrap(Bundle(url: app.bundleURL.appendingPathComponent("Watch/GolfTraxWatch.app")))
        XCTAssertEqual(watch.bundleIdentifier, "app.golftrax.watchkitapp")
        XCTAssertEqual(watch.infoDictionary?["WKCompanionAppBundleIdentifier"] as? String, "app.golftrax")
        XCTAssertNotNil(watch.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
        for key in ["CFBundleShortVersionString", "CFBundleVersion"] {
            XCTAssertEqual(watch.infoDictionary?[key] as? String, app.infoDictionary?[key] as? String)
        }
        XCTAssertNotNil(Bundle(url: watch.bundleURL.appendingPathComponent("PlugIns/GolfTraxWidget.appex")))
    }
}
