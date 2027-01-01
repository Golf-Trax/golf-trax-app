package app.golftrax.wear

import android.util.Log
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService

/** Woken by Play services, on a background thread, whether or not the app is open. */
class PhoneListenerService : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        val link = (application as WearApp).link
        for (event in events) {
            if (event.type != DataEvent.TYPE_CHANGED) continue
            try {
                link.receive(event.dataItem)
                link.publish()
            } catch (e: Exception) {
                // Not lost: the item stays with Play services and is read at next launch.
                Log.e("GolfTrax", "Could not take in the phone's message", e)
            }
        }
    }
}
