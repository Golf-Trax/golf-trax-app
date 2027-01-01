package app.golftrax.wear

import android.util.Log
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService

/** Woken by Play services, on a background thread, whether or not the app is open. */
class PhoneListenerService : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        val app = application as WearApp
        val link = app.link
        for (event in events) {
            if (event.type != DataEvent.TYPE_CHANGED) continue
            try {
                link.receive(event.dataItem)
            } catch (e: Exception) {
                // Not lost: the item stays with Play services.
                Log.e("GolfTrax", "Could not take in the phone's message", e)
                app.inBackground { link.readLatest() }
            }
        }
        try {
            link.publish()
        } catch (e: Exception) {
            Log.w("GolfTrax", "Could not answer the phone", e)
            app.inBackground { link.publish() }
        }
    }
}
