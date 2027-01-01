package app.golftrax.watch

import android.content.Context
import android.net.Uri
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Asset
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import java.io.IOException
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit.SECONDS

data class WatchStatus(
    val supported: Boolean,
    val paired: Boolean,
    val appInstalled: Boolean,
    val reachable: Boolean,
) {
    companion object {
        val UNSUPPORTED = WatchStatus(false, false, false, false)
    }
}

/**
 * The Wear OS Data Layer: one data item per side, each holding that side's newest
 * message. Play services stores it and delivers it whenever the two next meet.
 * Every call blocks; never use this on the main thread.
 */
internal class DataLayer(private val context: Context) {

    /**
     * Hand over the newest message. On a phone that can't have a watch, do nothing.
     * Throws if it was not handed over, and then JavaScript sends it again.
     */
    fun publish(message: String) {
        if (!hasPlayServices()) return
        val bytes = message.toByteArray()
        val request = PutDataMapRequest.create(PHONE_PATH).apply {
            // A data item holds 100 KB; an attachment has no such limit.
            if (bytes.size <= INLINE_LIMIT) dataMap.putByteArray(KEY_MESSAGE, bytes)
            else dataMap.putAsset(KEY_MESSAGE, Asset.createFromBytes(bytes))
            dataMap.putLong(KEY_SENT_AT, System.currentTimeMillis())
        }.asPutDataRequest().setUrgent()
        ifSupported { await(Wearable.getDataClient(context).putDataItem(request)) }
    }

    /**
     * Give [use] what the watch last wrote, read directly in case the service was
     * never woken. Throws if any of it could not be read, after using the rest.
     */
    fun latest(use: (String) -> Unit) {
        if (!hasPlayServices()) return
        val uri = Uri.Builder().scheme("wear").authority("*").path(WATCH_PATH).build()
        val items = ifSupported { await(Wearable.getDataClient(context).getDataItems(uri)) } ?: return
        var failure: Exception? = null
        try {
            for (item in items) {
                try {
                    textOf(item)?.let(use)
                } catch (e: Exception) {
                    failure = e
                }
            }
        } finally {
            items.release()
        }
        failure?.let { throw it }
    }

    /** The message in an item the watch wrote; null for anything else. */
    fun textOf(item: DataItem): String? {
        if (item.uri.path != WATCH_PATH) return null
        val map = DataMapItem.fromDataItem(item).dataMap
        map.getByteArray(KEY_MESSAGE)?.let { return it.decodeToString() }
        val asset = map.getAsset(KEY_MESSAGE) ?: return null
        val stream = await(Wearable.getDataClient(context).getFdForAsset(asset)).inputStream
            ?: throw IOException("The watch's message has not fully arrived")
        return stream.use { it.readBytes().decodeToString() }
    }

    /** As things are now: unsupported while Play services is being updated. */
    fun status(): WatchStatus = try {
        readStatus()
    } catch (_: TemporarilyUnavailable) {
        WatchStatus.UNSUPPORTED
    }

    private fun readStatus(): WatchStatus {
        if (!hasPlayServices()) return WatchStatus.UNSUPPORTED
        return ifSupported {
            val connected = await(Wearable.getNodeClient(context).connectedNodes)
            val capabilities = Wearable.getCapabilityClient(context)
            val installed = await(capabilities.getCapability(WATCH_CAPABILITY, CapabilityClient.FILTER_ALL)).nodes
            val reachable = await(capabilities.getCapability(WATCH_CAPABILITY, CapabilityClient.FILTER_REACHABLE)).nodes
            WatchStatus(
                supported = true,
                // A paired watch that is switched off and lacks the app can't be seen.
                paired = connected.isNotEmpty() || installed.isNotEmpty(),
                appInstalled = installed.isNotEmpty(),
                reachable = reachable.isNotEmpty(),
            )
        } ?: WatchStatus.UNSUPPORTED
    }

    private fun hasPlayServices(): Boolean =
        canHaveWatch(GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context))

    /** Null where Play services exists but has no wearable support, as on some tablets. */
    private fun <T> ifSupported(call: () -> T): T? = try {
        call()
    } catch (e: ApiException) {
        if (hasNoWatchSupport(e.statusCode, e.status.connectionResult?.errorCode)) null else throw e
    }

    private fun <T> await(task: Task<T>): T = try {
        Tasks.await(task, TIMEOUT_SECONDS, SECONDS)
    } catch (e: ExecutionException) {
        throw e.cause as? Exception ?: e
    }

    private companion object {
        const val PHONE_PATH = "/golftrax/phone"
        const val WATCH_PATH = "/golftrax/watch"
        const val WATCH_CAPABILITY = "golftrax_watch"
        const val KEY_MESSAGE = "message"
        const val KEY_SENT_AT = "sentAt"
        const val INLINE_LIMIT = 90_000
        const val TIMEOUT_SECONDS = 15L
    }
}
