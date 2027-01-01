package app.golftrax

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall

/** Resolve with what [work] returns, or reject with what it throws. Never leave JavaScript waiting. */
internal inline fun PluginCall.answer(work: () -> JSObject?) {
    val result = try {
        work()
    } catch (e: Exception) {
        reject(e.message ?: e.javaClass.simpleName, e)
        return
    }
    if (result == null) resolve() else resolve(result)
}

internal fun PluginCall.need(name: String): String =
    requireNotNull(getString(name)) { "Missing $name" }
