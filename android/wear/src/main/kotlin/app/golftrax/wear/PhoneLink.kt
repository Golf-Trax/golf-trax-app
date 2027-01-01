package app.golftrax.wear

import android.content.Context
import android.net.Uri
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Asset
import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMap
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import java.io.IOException
import java.util.concurrent.TimeUnit.SECONDS

/**
 * The Data Layer side of docs/MOBILE.md §5: one data item per device, always the
 * newest message. Play services stores it and delivers it when the two next meet,
 * so nothing here retries or polls. Every call blocks; never use the main thread.
 */
class PhoneLink(context: Context, private val scores: Scores) {
    private val app = context.applicationContext
    private val client by lazy { Wearable.getDataClient(app) }
    private val sent = app.getSharedPreferences("link", Context.MODE_PRIVATE)

    /** Tell the phone everything, if it needs telling (see [mustTell]) or `always`. */
    @Synchronized
    fun publish(always: Boolean = false) {
        val news = scores.news()
        val lacks = scores.lacks()
        val told = Told(sent.getString(NEWS, null), sent.getString(ANSWERED, null))
        // It has everything again, so losing the same scores later deserves a new answer.
        if (lacks == null && scores.hasHeardPhone()) sent.edit().remove(ANSWERED).apply()
        if (!always && !mustTell(told, news, lacks)) return
        val now = System.currentTimeMillis()
        val bytes = scores.message(now).toByteArray()
        val request = PutDataMapRequest.create(WATCH_PATH).apply {
            // A data item holds 100 KB; an attachment has no such limit.
            if (bytes.size <= INLINE_LIMIT) {
                dataMap.putByteArray(MESSAGE, bytes)
            } else {
                dataMap.putAsset(MESSAGE, Asset.createFromBytes(bytes))
            }
            dataMap.putLong(SENT_AT, now)
        }.asPutDataRequest().setUrgent()
        await(client.putDataItem(request))
        sent.edit().putString(NEWS, news).apply()
        if (lacks != null) sent.edit().putString(ANSWERED, lacks).apply()
    }

    /** What the phone last wrote, in case it arrived while nobody was listening. */
    fun readLatest() {
        val uri = Uri.Builder().scheme("wear").authority("*").path(PHONE_PATH).build()
        val items = await(client.getDataItems(uri))
        try {
            // More than one only after changing phones; the newest must have the last word.
            items.map { it.freeze() }.sortedBy { dataMapOf(it).getLong(SENT_AT) }.forEach(::receive)
        } finally {
            items.release()
        }
    }

    fun receive(item: DataItem) {
        if (item.uri.path != PHONE_PATH) return
        val map = dataMapOf(item)
        val bytes = map.getByteArray(MESSAGE) ?: map.getAsset(MESSAGE)?.let { asset ->
            val stream = await(client.getFdForAsset(asset)).inputStream
                ?: throw IOException("the phone's message has not fully arrived")
            stream.use { it.readBytes() }
        } ?: return
        scores.receive(String(bytes, Charsets.UTF_8))
    }

    private fun dataMapOf(item: DataItem): DataMap = DataMapItem.fromDataItem(item).dataMap

    private fun <T> await(task: Task<T>): T = Tasks.await(task, 15, SECONDS)

    private companion object {
        const val WATCH_PATH = "/golftrax/watch"
        const val PHONE_PATH = "/golftrax/phone"
        const val MESSAGE = "message"
        const val SENT_AT = "sentAt"
        const val INLINE_LIMIT = 90_000
        const val NEWS = "news"
        const val ANSWERED = "answered"
    }
}
