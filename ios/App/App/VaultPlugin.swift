import Capacitor
import ScoreCore

/// docs/MOBILE.md §6 and §9: a copy of every round outside the web view's storage.
@objc(VaultPlugin)
final class VaultPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "VaultPlugin"
    let jsName = "Vault"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "put", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "all", returnType: CAPPluginReturnPromise),
    ]

    /// Capacitor calls plugin methods one at a time on its own queue, so this needs no lock.
    private var opened: VaultStore?

    private func vault() throws -> VaultStore {
        if let opened { return opened }
        let vault = try PhoneStorage.openVault()
        opened = vault
        return vault
    }

    /// Resolves only once the text is on storage under its final name.
    @objc func put(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let text = call.getString("text") else {
            call.reject("id and text are required")
            return
        }
        do {
            try vault().put(id: id, text: text)
            call.resolve()
        } catch {
            call.reject("The round could not be saved: \(error)")
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("id is required")
            return
        }
        do {
            try vault().remove(id: id)
            call.resolve()
        } catch {
            call.reject("The round could not be removed: \(error)")
        }
    }

    @objc func all(_ call: CAPPluginCall) {
        do {
            let items = try vault().all()
            call.resolve(["items": items.map { ["id": $0.id, "text": $0.text] }])
        } catch {
            call.reject("The vault could not be read: \(error)")
        }
    }
}
