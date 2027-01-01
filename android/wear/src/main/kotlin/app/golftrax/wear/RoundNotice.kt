package app.golftrax.wear

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status

/**
 * The ongoing activity: while a round is on, a raised wrist returns to it and the
 * watch face carries a one-tap icon. It is only a notification; no service, no
 * wakelock, no location.
 */
object RoundNotice {
    private const val CHANNEL = "round"
    private const val ID = 1

    fun isAllowed(context: Context): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission") // isAllowed checks it
    fun show(context: Context, now: Snapshot) {
        val manager = NotificationManagerCompat.from(context)
        val card = now.cards.find { it.id == now.active && !it.done }
        if (card == null) {
            manager.cancel(ID)
            return
        }
        if (!isAllowed(context)) return
        manager.createNotificationChannel(
            NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_LOW)
                .setName(context.getString(R.string.round_channel))
                .build(),
        )
        val open = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val text = "Hole ${startHole(card)}, ${toParText(card.toPar)}"
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_flag)
            .setContentTitle(card.course)
            .setContentText(text)
            .setContentIntent(open)
            .setCategory(NotificationCompat.CATEGORY_WORKOUT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
        OngoingActivity.Builder(context, ID, notification)
            .setStaticIcon(R.drawable.ic_flag)
            .setTouchIntent(open)
            .setStatus(Status.Builder().addTemplate(text).build())
            .build()
            .apply(context)
        manager.notify(ID, notification.build())
    }
}
