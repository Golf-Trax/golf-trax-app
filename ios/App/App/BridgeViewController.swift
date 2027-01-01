import Capacitor

/// The web app, with the two plugins that live in this target rather than in a package.
final class BridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(WatchBridgePlugin())
        bridge?.registerPluginInstance(VaultPlugin())
    }
}
