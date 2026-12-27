package com.hitmickey.biubiu

import android.app.*
import android.content.*
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.media.*
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.*
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import java.lang.ref.WeakReference
import org.json.JSONObject

internal object PhoneControls {
    @JvmStatic external fun command(action: Int, value: Long)
    @JvmStatic external fun positionMs(): Long
    @JvmStatic external fun statusLyricsAction(enabled: Boolean, hideTranslation: Boolean, needsPermission: Boolean)
}

/** Android is a media controller. Rust owns playback, queue progression and saved position. */
class PlaybackService : Service() {
    companion object {
        private const val CHANNEL = "playback"
        private const val ID = 12
        private const val TOGGLE_LYRICS = "com.hitmickey.biubiu.action.TOGGLE_LYRICS"
        private const val EXIT_APP = "com.hitmickey.biubiu.action.EXIT_APP"
        private const val PAUSE_GRACE_MS = 10 * 60 * 1000L
        private const val SEEK_STEP_MS = 10_000L
        private var current: PlaybackService? = null
        private var owner = WeakReference<MainActivity>(null)
        internal fun attach(activity: MainActivity) {
            owner.get()?.keepPlaybackSession(false)
            owner = WeakReference(activity)
            if (current?.session?.isActive == true) activity.keepPlaybackSession(true)
        }
        internal fun detach(activity: MainActivity) {
            activity.keepPlaybackSession(false)
            if (owner.get() === activity) owner.clear()
        }
        private var snapshot = JSONObject()
        private var artwork: Bitmap? = null
        internal fun setArtwork(key: Long, bitmap: Bitmap) {
            if (key == 0L || snapshot.optLong("artworkKey") != key) return
            artwork = bitmap
            current?.sync()
        }
        private val lyrics = StatusLyricsState()
        internal fun nativeLyrics(id: String, track: StatusLyricTrack?, offset: Long, hideTranslation: Boolean) {
            if (!lyrics.enabled || snapshot.optString("playId") != id ||
                lyrics.hideTranslation != hideTranslation) return
            lyrics.track = track
            lyrics.offset = offset
            current?.syncLyrics()
        }
        fun updateLyrics(args: JSONObject) {
            if (args.optString("kind") == "offset" && args.has("id") &&
                args.optString("id") != snapshot.optString("playId")) return
            lyrics.update(args)
            current?.syncLyrics()
        }
        fun setAppVisible(visible: Boolean) {
            lyrics.appVisible = visible
            current?.syncLyrics()
        }
        fun update(context: Context, state: JSONObject) {
            val previous = snapshot
            snapshot = state
            val artworkChanged = previous.optLong("artworkKey") != state.optLong("artworkKey")
            if (artworkChanged) artwork = null
            if (previous.optString("playId") != state.optString("playId") &&
                lyrics.track?.id == previous.optString("playId")) {
                lyrics.track = null
                lyrics.offset = 0L
            }
            val service = current
            // The service may be bound but no longer started after a long pause.
            if (state.optBoolean("playing") && service?.inForeground != true) {
                context.startForegroundService(Intent(context, PlaybackService::class.java))
                return
            }
            if (service == null || !service.session.isActive) return
            if (!artworkChanged && previous.optBoolean("playing") == state.optBoolean("playing") &&
                previous.optBoolean("hasTrack") == state.optBoolean("hasTrack") &&
                previous.optString("playId") == state.optString("playId") &&
                previous.optString("title") == state.optString("title") &&
                previous.optString("artist") == state.optString("artist") &&
                previous.optDouble("duration", 0.0) == state.optDouble("duration", 0.0) &&
                previous.optBoolean("mixWithOtherApps", true) == state.optBoolean("mixWithOtherApps", true)) {
                // Clock corrections don't need a new notification or audio focus.
                service.syncPosition()
                if (previous.optDouble("rate") != state.optDouble("rate") ||
                    previous.optLong("timeline") != state.optLong("timeline")) service.syncLyrics()
            } else service.sync()
        }
    }

    private lateinit var session: MediaSession
    private lateinit var audio: AudioManager
    private lateinit var focus: AudioFocusRequest
    private lateinit var wake: PowerManager.WakeLock
    private lateinit var notifications: NotificationManager
    private var inForeground = false
    private val handler = Handler(Looper.getMainLooper())
    private var pausePending = false
    private val endPauseGrace = Runnable {
        pausePending = false
        if (inForeground && !snapshot.optBoolean("playing")) {
            // Keep the real paused session bound to the open activity, without
            // indefinitely retaining foreground priority or a started service.
            stopForeground(STOP_FOREGROUND_DETACH)
            inForeground = false
            stopSelf()
        }
    }

    private fun cancelPauseGrace() {
        if (pausePending) handler.removeCallbacks(endPauseGrace)
        pausePending = false
    }
    private val lyricsAction = PlaybackState.CustomAction.Builder(
        TOGGLE_LYRICS, "打开 / 关闭悬浮窗状态栏歌词", R.drawable.ic_media_lyrics).build()
    private val exitAction = PlaybackState.CustomAction.Builder(
        EXIT_APP, "退出 BiuBiu", R.drawable.ic_media_exit).build()
    private val notificationArtwork by lazy { Icon.createWithResource(this, R.mipmap.ic_launcher_round) }
    private val mediaArtworkUri by lazy {
        "${ContentResolver.SCHEME_ANDROID_RESOURCE}://$packageName/${R.drawable.media_artwork}"
    }
    private var focused = false
    private var lyricWindow: StatusLyricsWindow? = null

    private fun syncLyrics() {
        val track = lyrics.visibleTrack(snapshot.optString("playId"), snapshot.optBoolean("playing"))
        if (track == null) {
            lyricWindow?.close()
            lyricWindow = null
            return
        }
        try {
            val window = lyricWindow ?: StatusLyricsWindow(this).also { lyricWindow = it }
            window.sync(track, lyrics.style, lyrics.offset, snapshot.optDouble("rate", 1.0))
        } catch (e: RuntimeException) {
            // A missing display or an OEM overlay restriction must not stop audio playback.
            lyricWindow?.close()
            lyricWindow = null
            Log.w("BiuBiu", "Unable to display status lyrics", e)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        syncLyrics()
    }
    private val becomingNoisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { PhoneControls.command(2, 0) }
    }

    override fun onCreate() {
        super.onCreate()
        current = this
        notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, "音乐播放", NotificationManager.IMPORTANCE_LOW))
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BiuBiu:playback")
        audio = getSystemService(AudioManager::class.java)
        focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setOnAudioFocusChangeListener { change ->
                if (focused && !snapshot.optBoolean("mixWithOtherApps", true) &&
                    (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)) {
                    PhoneControls.command(2, 0)
                }
            }.build()
        session = MediaSession(this, "BiuBiu").apply {
            // Match MediaSessionCompat for controllers that still inspect the
            // transport flags, even though Android 8+ handles them implicitly.
            @Suppress("DEPRECATION")
            setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = PhoneControls.command(1, 0)
                override fun onPause() = PhoneControls.command(2, 0)
                override fun onStop() {
                    PhoneControls.command(2, 0)
                    endSession()
                }
                override fun onCustomAction(action: String, extras: Bundle?) = handleCardAction(action)
                override fun onSkipToNext() = PhoneControls.command(3, 0)
                override fun onSkipToPrevious() = PhoneControls.command(4, 0)
                override fun onSeekTo(pos: Long) = seekFromSystem(pos)
                override fun onFastForward() = seekFromSystem(PhoneControls.positionMs() + SEEK_STEP_MS)
                override fun onRewind() = seekFromSystem(PhoneControls.positionMs() - SEEK_STEP_MS)
            })
            setSessionActivity(launchIntent())
            isActive = true
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(becomingNoisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), RECEIVER_NOT_EXPORTED)
        else registerReceiver(becomingNoisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
    }

    private fun launchIntent() = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    private fun action(command: Int, icon: Int, name: String) =
        notificationAction(Intent(this, PlaybackService::class.java).putExtra("command", command), command, icon, name)

    private fun action(custom: PlaybackState.CustomAction) =
        notificationAction(Intent(this, PlaybackService::class.java).setAction(custom.action), 0, custom.icon, custom.name)

    private fun notificationAction(intent: Intent, request: Int, icon: Int, name: CharSequence) =
        Notification.Action.Builder(Icon.createWithResource(this, icon), name,
            PendingIntent.getService(this, request, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)).build()

    // Modern controllers use MediaSession, older notification panels use PendingIntents.
    private fun handleCardAction(action: String) {
        if (!session.isActive) return
        when (action) {
            TOGGLE_LYRICS -> {
                val needsPermission = !lyrics.enabled && !Settings.canDrawOverlays(this)
                if (!needsPermission) {
                    lyrics.enabled = !lyrics.enabled
                    syncLyrics()
                }
                PhoneControls.statusLyricsAction(lyrics.enabled, lyrics.hideTranslation, needsPermission)
                val message = when {
                    needsPermission -> "请打开 BiuBiu 授予悬浮窗权限"
                    lyrics.enabled -> "已开启状态栏歌词"
                    else -> "已关闭状态栏歌词"
                }
                Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
            }
            EXIT_APP -> {
                // Pause saves the current position. Finishing the single activity
                // runs Tauri's normal exit cleanup, including decoder and downloads.
                val activity = owner.get()
                PhoneControls.command(2, 0)
                endSession()
                activity?.finishAndRemoveTask()
            }
        }
    }

    private fun seekFromSystem(requested: Long) {
        if (!session.isActive || !snapshot.optBoolean("hasTrack")) return
        val duration = (snapshot.optDouble("duration", 0.0) * 1000).toLong()
        val target = requested.coerceIn(0L, if (duration > 0) duration else Long.MAX_VALUE)
        // A tap has no intermediate drag feedback. Acknowledge it immediately,
        // then reconcile with the engine's clock on the next native snapshot.
        syncPosition(target)
        PhoneControls.command(5, target)
    }

    private fun syncPosition(target: Long? = null) {
        val playing = snapshot.optBoolean("playing")
        val state = when {
            !playing -> PlaybackState.STATE_PAUSED
            snapshot.optBoolean("buffering") -> PlaybackState.STATE_BUFFERING
            else -> PlaybackState.STATE_PLAYING
        }
        // Sample at publication time even when the activity's UI thread was busy.
        val position = target ?: PhoneControls.positionMs()
        val speed = if (state == PlaybackState.STATE_PLAYING) snapshot.optDouble("rate", 1.0).toFloat() else 0f
        session.setPlaybackState(PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
                PlaybackState.ACTION_STOP or PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or
                PlaybackState.ACTION_SEEK_TO or PlaybackState.ACTION_REWIND or PlaybackState.ACTION_FAST_FORWARD)
            .addCustomAction(lyricsAction)
            .addCustomAction(exitAction)
            .setState(state, position, speed, SystemClock.elapsedRealtime()).build())
    }

    private fun sync(startRequested: Boolean = false) {
        val playing = snapshot.optBoolean("playing")
        val hasTrack = snapshot.optBoolean("hasTrack")
        if (!session.isActive && !startRequested) return
        if (startRequested) {
            session.isActive = true
            owner.get()?.keepPlaybackSession(true)
        }
        val title = snapshot.optString("title", "BiuBiu")
        val artist = snapshot.optString("artist", "")
        val picture = artwork
        session.setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE,title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST,artist)
            .apply {
                if (!snapshot.isNull("album")) putString(MediaMetadata.METADATA_KEY_ALBUM, snapshot.getString("album"))
                if (picture != null) {
                    putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, picture)
                } else {
                    putString(MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI, mediaArtworkUri)
                    putString(MediaMetadata.METADATA_KEY_ART_URI, mediaArtworkUri)
                }
            }
            .putLong(MediaMetadata.METADATA_KEY_DURATION,(snapshot.optDouble("duration",0.0)*1000).toLong()).build())
        syncPosition()
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_playback).setLargeIcon(picture?.let { Icon.createWithBitmap(it) } ?: notificationArtwork)
            .setColor(0xff1088ff.toInt()).setContentTitle(title).setContentText(artist)
            .setContentIntent(launchIntent()).setOnlyAlertOnce(true).setShowWhen(false)
            .addAction(action(lyricsAction))
            .addAction(action(4, android.R.drawable.ic_media_previous, "上一首"))
            .addAction(action(if(playing) 2 else 1, if(playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                if (playing) "暂停" else "播放"))
            .addAction(action(3, android.R.drawable.ic_media_next, "下一首"))
            .addAction(action(exitAction))
            .setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(1, 2, 3)).build()
        // A startForegroundService request must be fulfilled even if a pause
        // arrived before onStartCommand. Track changes only update the card.
        if (!inForeground && (playing || startRequested)) {
            startForeground(ID, notification)
            inForeground = true
        } else if (playing || hasTrack) {
            notifications.notify(ID, notification)
        }
        syncLyrics()
        if (playing) {
            cancelPauseGrace()
            if (!wake.isHeld) wake.acquire()
            if (snapshot.optBoolean("mixWithOtherApps", true)) {
                if (focused) audio.abandonAudioFocusRequest(focus)
                focused = false
            } else if (!focused) {
                focused = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                if (!focused) PhoneControls.command(2, 0)
            }
        } else {
            if (focused) audio.abandonAudioFocusRequest(focus)
            focused = false
            if (wake.isHeld) wake.release()
            if (!hasTrack) {
                endSession()
            } else if (inForeground && !pausePending) {
                // Metadata, artwork and position updates must not extend the grace period.
                pausePending = handler.postDelayed(endPauseGrace, PAUSE_GRACE_MS)
            }
        }
    }

    private fun endSession() {
        cancelPauseGrace()
        session.isActive = false
        owner.get()?.keepPlaybackSession(false)
        if (inForeground) stopForeground(STOP_FOREGROUND_REMOVE)
        inForeground = false
        notifications.cancel(ID)
        stopSelf()
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val custom = intent?.action
        if (custom == TOGGLE_LYRICS || custom == EXIT_APP) {
            handleCardAction(custom)
            // A legacy button can re-start a bound service after its pause grace period.
            if (!inForeground) stopSelfResult(startId)
            return START_NOT_STICKY
        }
        sync(startRequested = intent?.hasExtra("command") == false)
        intent?.getIntExtra("command", 0)?.takeIf { it in 1..4 }?.let { PhoneControls.command(it, 0) }
        return START_NOT_STICKY
    }
    override fun onBind(intent: Intent?) = Binder()
    override fun onTaskRemoved(rootIntent: Intent?) {
        if (!snapshot.optBoolean("playing")) endSession()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        cancelPauseGrace()
        current = null
        lyricWindow?.close()
        lyricWindow = null
        unregisterReceiver(becomingNoisy)
        if (focused) audio.abandonAudioFocusRequest(focus)
        if (wake.isHeld) wake.release()
        session.release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        notifications.cancel(ID)
        super.onDestroy()
    }
}
