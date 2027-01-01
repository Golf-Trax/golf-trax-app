package app.golftrax.watch

import android.util.Log
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService

/**
 * Puts each message from the watch on disk, whether or not the app is open. Play
 * services calls this on a background thread.
 */
class WatchListenerService : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        val link = DataLayer(this)
        for (event in events) {
            if (event.type != DataEvent.TYPE_CHANGED) continue
            try {
                link.textOf(event.dataItem)?.let { Received.store(this, it) }
            } catch (e: Exception) {
                // Not lost: the item stays with Play services, and is read again now if
                // the app is open, else when it next is.
                Log.e("WatchLink", "Could not store a message from the watch", e)
                Received.readAgain?.invoke()
            }
        }
    }
}
