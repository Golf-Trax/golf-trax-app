import Capacitor
import ScoreCore

/// docs/MOBILE.md §9. The work is in `WatchConnection`, which outlives the web view.
@objc(WatchBridgePlugin)
final class WatchBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "WatchBridgePlugin"
    let jsName = "WatchBridge"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "publish", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "done", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    override func load() {
        WatchConnection.shared.onMessage = { [weak self] item in
            self?.notifyListeners("message", data: ["id": item.id, "text": item.text])
        }
    }

    @objc func publish(_ call: CAPPluginCall) {
        guard let message = call.getString("message") else {
            call.reject("message is required")
            return
        }
        WatchConnection.shared.publish(message)
        call.resolve()
    }

    @objc func pending(_ call: CAPPluginCall) {
        do {
            let items = try WatchConnection.shared.inbox().pending()
            call.resolve(["messages": items.map { ["id": $0.id, "text": $0.text] }])
        } catch {
            call.reject("The watch inbox could not be read: \(error)")
        }
    }

    @objc func done(_ call: CAPPluginCall) {
        guard let ids = call.getArray("ids", String.self) else {
            call.reject("ids is required")
            return
        }
        do {
            try WatchConnection.shared.inbox().done(ids)
            call.resolve()
        } catch {
            call.reject("The watch inbox could not be changed: \(error)")
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        let status = WatchConnection.shared.status
        call.resolve([
            "supported": status.supported,
            "paired": status.paired,
            "appInstalled": status.appInstalled,
            "reachable": status.reachable,
        ])
    }
}
