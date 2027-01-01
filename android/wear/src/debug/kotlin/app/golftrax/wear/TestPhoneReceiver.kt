package app.golftrax.wear

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Base64
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.concurrent.thread

/**
 * Stands in for the phone in android/e2e/watch.mjs, where no phone is paired. It
 * writes the same data item the phone app would, so Play services delivers it to
 * [PhoneListenerService] as usual. With `direct` it skips Play services and hands the
 * message to the store, for an emulator whose Play services don't work.
 */
class TestPhoneReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as WearApp
        val message = Base64.decode(intent.getStringExtra("message"), Base64.DEFAULT)
        val direct = intent.getBooleanExtra("direct", false)
        val pending = goAsync()
        thread {
            val answer = try {
                if (direct) {
                    app.scores.receive(String(message, Charsets.UTF_8))
                } else {
                    val request = PutDataMapRequest.create("/golftrax/phone").apply {
                        dataMap.putByteArray("message", message)
                        dataMap.putLong("sentAt", System.currentTimeMillis())
                    }.asPutDataRequest().setUrgent()
                    Tasks.await(Wearable.getDataClient(app).putDataItem(request), 15, SECONDS)
                }
                "delivered"
            } catch (e: Exception) {
                e.toString()
            }
            pending.setResult(Activity.RESULT_OK, answer, null)
            pending.finish()
        }
    }
}
