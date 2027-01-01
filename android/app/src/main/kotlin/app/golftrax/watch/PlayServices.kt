package app.golftrax.watch

import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.api.CommonStatusCodes
import java.io.IOException

/** Play services can't be used at the moment. Unlike having none, this is worth a retry. */
internal class TemporarilyUnavailable(message: String) : IOException(message)

/**
 * Whether this phone can have a watch at all, from `isGooglePlayServicesAvailable`.
 * Throws if Play services is only being updated: the message must not count as sent.
 */
internal fun canHaveWatch(availability: Int): Boolean = when (availability) {
    ConnectionResult.SUCCESS -> true
    ConnectionResult.SERVICE_UPDATING -> throw TemporarilyUnavailable("Google Play services is updating")
    else -> false
}

/**
 * Whether a failed call means Play services has no watch support here, as on some
 * tablets. The same status code also covers a connection that merely dropped, which
 * only the connection's own error tells apart.
 */
internal fun hasNoWatchSupport(statusCode: Int, connectionError: Int?): Boolean =
    statusCode == CommonStatusCodes.API_NOT_CONNECTED && connectionError == ConnectionResult.API_UNAVAILABLE
