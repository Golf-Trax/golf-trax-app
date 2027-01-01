package app.golftrax.wear

import android.Manifest
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.ambient.AmbientLifecycleObserver

class MainActivity : ComponentActivity() {
    private val model by viewModels<RoundViewModel>()
    private var ambient by mutableStateOf(false)

    private val askForNotices = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            val app = application as WearApp
            app.inBackground { RoundNotice.show(app, app.scores.snapshot()) }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Keeps the hole and total on a dimmed screen instead of leaving the app.
        lifecycle.addObserver(
            AmbientLifecycleObserver(
                this,
                object : AmbientLifecycleObserver.AmbientLifecycleCallback {
                    override fun onEnterAmbient(ambientDetails: AmbientLifecycleObserver.AmbientDetails) {
                        ambient = true
                    }

                    override fun onExitAmbient() {
                        ambient = false
                    }
                },
            ),
        )
        setContent {
            val ui by model.ui.collectAsStateWithLifecycle()
            val playing = ui.card != null && ui.screen != Screen.FINISHED
            LaunchedEffect(playing) {
                // Asked once, when there is a round to return to; refusing costs only the icon.
                val asked = getPreferences(MODE_PRIVATE)
                if (playing && !RoundNotice.isAllowed(this@MainActivity) && !asked.getBoolean(ASKED, false)) {
                    asked.edit().putBoolean(ASKED, true).apply()
                    askForNotices.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
            GolfTraxApp(ui, model, ambient, leave = ::finish)
        }
    }

    override fun onStart() {
        super.onStart()
        model.catchUp()
    }

    private companion object {
        const val ASKED = "askedForNotices"
    }
}
