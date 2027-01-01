package app.golftrax.watch

import android.util.Log
import app.golftrax.answer
import app.golftrax.need
import app.golftrax.store.StoredText
import app.golftrax.store.toJs
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.Executors

/** docs/MOBILE.md §9. */
@CapacitorPlugin(name = "WatchBridge")
class WatchBridgePlugin : Plugin() {
    private val link by lazy { DataLayer(context) }
    private val inbox by lazy { Received.inbox(context) }

    /** Play services calls block, and must not hold up the Vault on Capacitor's own thread. */
    private val worker = Executors.newSingleThreadExecutor()

    private val onStored: (StoredText) -> Unit = { notifyListeners("message", it.toJs()) }

    override fun load() {
        Received.listener = onStored
        worker.execute {
            try {
                link.latest().forEach { Received.store(context, it) }
            } catch (e: Exception) {
                Log.w("WatchLink", "Could not read the watch's latest message", e)
            }
        }
    }

    override fun handleOnDestroy() {
        // A relaunch can load the new plugin before the old one is destroyed.
        if (Received.listener === onStored) Received.listener = null
        worker.shutdown()
    }

    @PluginMethod
    fun publish(call: PluginCall) = worker.execute {
        call.answer {
            link.publish(call.need("message"))
            null
        }
    }

    @PluginMethod
    fun status(call: PluginCall) = worker.execute {
        call.answer {
            val s = link.status()
            JSObject()
                .put("supported", s.supported)
                .put("paired", s.paired)
                .put("appInstalled", s.appInstalled)
                .put("reachable", s.reachable)
        }
    }

    @PluginMethod
    fun pending(call: PluginCall) = call.answer {
        JSObject().put("messages", inbox.pending().toJs())
    }

    @PluginMethod
    fun done(call: PluginCall) = call.answer {
        inbox.done(requireNotNull(call.getArray("ids")) { "Missing ids" }.toList<String>())
        null
    }
}
