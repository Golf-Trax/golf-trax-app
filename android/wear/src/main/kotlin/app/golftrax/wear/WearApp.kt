package app.golftrax.wear

import android.app.Application
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** One process, one store: the screen and the listener service share this. */
class WearApp : Application() {
    val scores by lazy { Scores(this) }
    val link by lazy { PhoneLink(this, scores) }

    /** Outlives the screen, so a message is still sent if the wrist drops right after a tap. */
    private val background = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun inBackground(work: () -> Unit) {
        background.launch {
            try {
                work()
            } catch (e: Exception) {
                // The scores are in the journal; the next tap or start sends them.
                Log.w("GolfTrax", "Could not talk to the phone", e)
            }
        }
    }
}
