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

    /** Retries [work] a few times if it fails. */
    fun inBackground(work: () -> Unit) {
        background.launch {
            // The scores are in the journal whatever happens here.
            persist(onFailure = { Log.w("GolfTrax", "Could not talk to the phone", it) }, work = work)
        }
    }
}
