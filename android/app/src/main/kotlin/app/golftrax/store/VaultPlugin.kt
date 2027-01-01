package app.golftrax.store

import android.util.Log
import app.golftrax.answer
import app.golftrax.need
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File

/**
 * A copy of every round outside the web view (docs/MOBILE.md §6, §9). Its folder is
 * the only thing Android backs up (res/xml/data_extraction_rules.xml).
 */
@CapacitorPlugin(name = "Vault")
class VaultPlugin : Plugin() {
    private val files by lazy { DurableFiles(File(context.filesDir, "vault")) }

    @PluginMethod
    fun put(call: PluginCall) = call.answer {
        files.put(call.need("id"), call.need("text"))
        null
    }

    @PluginMethod
    fun remove(call: PluginCall) = call.answer {
        files.remove(call.need("id"))
        null
    }

    @PluginMethod
    fun all(call: PluginCall) = call.answer {
        val items = files.all { Log.w("Vault", "Unreadable file ${it.name}") }
        JSObject().put("items", items.toJs())
    }
}

internal fun StoredText.toJs(): JSObject = JSObject().put("id", id).put("text", text)

internal fun List<StoredText>.toJs(): JSArray = JSArray().also { array -> forEach { array.put(it.toJs()) } }
