package com.hitmickey.biubiu

import android.content.ComponentName
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.IBinder
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    // The activity still owns the paused session while another app is on screen.
    // Bind only after playback starts, and never create a player on a cold launch.
    private var playbackBound = false
    private val playbackConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) = Unit
        override fun onServiceDisconnected(name: ComponentName) = Unit
    }

    internal fun keepPlaybackSession(keep: Boolean) {
        if (keep == playbackBound) return
        if (keep) {
            playbackBound = bindService(Intent(this, PlaybackService::class.java),
                playbackConnection, BIND_AUTO_CREATE)
        } else {
            unbindService(playbackConnection)
            playbackBound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        PlaybackService.attach(this)
        val content = findViewById<android.view.View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }
    override fun onStart() {
        super.onStart()
        PhoneControls.command(0,1)
        PlaybackService.setAppVisible(true)
    }
    override fun onStop() {
        PlaybackService.setAppVisible(false)
        PhoneControls.command(0,0)
        super.onStop()
    }
    override fun onDestroy() {
        PlaybackService.detach(this)
        super.onDestroy()
    }
}
