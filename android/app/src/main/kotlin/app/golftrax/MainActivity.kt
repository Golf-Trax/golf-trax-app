package app.golftrax

import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import app.golftrax.store.VaultPlugin
import app.golftrax.watch.WatchBridgePlugin
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        registerPlugin(VaultPlugin::class.java)
        registerPlugin(WatchBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        // Capacitor's SystemBars plugin then hands the insets to the page.
        enableEdgeToEdge()
    }
}
