package com.hitmickey.biubiu

import android.app.AppOpsManager
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.hardware.display.DisplayManager
import android.hardware.input.InputManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import kotlin.math.ceil
import kotlin.math.min

/** A single touch-through line owned by the existing media service. */
internal class StatusLyricsWindow(private val service: PlaybackService) {
    private val context = if (Build.VERSION.SDK_INT >= 30) {
        val display = service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
        service.createDisplayContext(display).createWindowContext(LayoutParams.TYPE_APPLICATION_OVERLAY, null)
    } else service
    private val manager = context.getSystemService(WindowManager::class.java)
    private val line = LyricLineView(context) {
        // WindowManager can detach the view independently of remove(). Wait until
        // the current detach completes before trying to add the same view again.
        if (added) {
            added = false
            retry()
        }
    }
    private val params = LayoutParams(
        1, 1, LayoutParams.TYPE_APPLICATION_OVERLAY,
        LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.LEFT
        if (Build.VERSION.SDK_INT >= 30) {
            setFitInsetsTypes(0)
            layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        } else if (Build.VERSION.SDK_INT >= 28) {
            layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        // Android 12+ also tests overlay opacity before delivering touches to the app below.
        if (Build.VERSION.SDK_INT >= 31) {
            alpha = min(0.8f, context.getSystemService(InputManager::class.java).maximumObscuringOpacityForTouch)
        }
    }
    private var added = false
    private var closed = false
    private val main = Handler(Looper.getMainLooper())
    private var attempts = 0
    private val recheck = Runnable { refresh(waitForWake = true) }
    private val verifyAttachment = Runnable {
        // addView returns before the first traversal. Only reset the retry budget
        // once the window has actually stayed attached.
        if (line.isAttachedToWindow) attempts = 0
        else if (added) {
            remove()
            retry()
        }
    }
    private val ops = service.getSystemService(AppOpsManager::class.java)
    private val permission = AppOpsManager.OnOpChangedListener { _, _ ->
        // Revocation may happen while the WebView is in the background.
        main.post { refreshFromEvent() }
    }
    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_SCREEN_OFF) {
                main.removeCallbacks(recheck)
                remove()
            } else refreshFromEvent(waitForWake = true)
        }
    }

    init {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        // Only protected system broadcasts belong in this filter. USER_PRESENT can
        // come from SystemUI's own UID, which RECEIVER_NOT_EXPORTED would reject.
        service.registerReceiver(screen, filter)
        runCatching { ops.startWatchingMode(AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, service.packageName, permission) }
    }

    fun sync(track: StatusLyricTrack, style: StatusLyricStyle, offset: Long, rate: Double) {
        line.configure(track, style, offset, rate)
        refreshFromEvent()
    }

    private fun refreshFromEvent(waitForWake: Boolean = false) {
        main.removeCallbacks(recheck)
        attempts = 0
        refresh(waitForWake)
    }

    private fun retry() {
        main.removeCallbacks(verifyAttachment)
        if (closed || attempts >= 5) return
        main.removeCallbacks(recheck)
        main.postDelayed(recheck, 200L shl attempts)
        attempts++
    }

    private fun refresh(waitForWake: Boolean) {
        if (closed) return
        try {
            val interactive = service.getSystemService(PowerManager::class.java).isInteractive
            if (!interactive || service.getSystemService(KeyguardManager::class.java).isKeyguardLocked) {
                // SCREEN_ON / USER_PRESENT can arrive before the display and keyguard are ready.
                remove()
                if (interactive || waitForWake) retry()
                return
            }
            if (!Settings.canDrawOverlays(service)) {
                remove()
                return
            }
            val metrics = context.resources.displayMetrics
            val width = if (Build.VERSION.SDK_INT >= 30) manager.currentWindowMetrics.bounds.width() else metrics.widthPixels
            val style = line.style
            val w = style.widthPx(width, metrics.density)
            val h = line.lineHeight
            val x = style.leftPx(width, metrics.density)
            val changed = params.width != w || params.height != h || params.x != x || params.y != style.vertical
            params.width = w
            params.height = h
            params.x = x
            params.y = style.vertical
            if (!added || line.parent == null) {
                main.removeCallbacks(verifyAttachment)
                manager.addView(line, params)
                added = true
                main.postDelayed(verifyAttachment, 1000L)
            } else if (changed) manager.updateViewLayout(line, params)
        } catch (e: RuntimeException) {
            // Permission can be revoked between canDrawOverlays and addView.
            remove()
            retry()
            Log.w("BiuBiu", "Unable to attach status lyrics", e)
        }
    }

    private fun remove() {
        main.removeCallbacks(verifyAttachment)
        if (!added) return
        added = false
        runCatching { manager.removeViewImmediate(line) }
    }

    fun close() {
        closed = true
        main.removeCallbacks(recheck)
        runCatching { ops.stopWatchingMode(permission) }
        remove()
        service.unregisterReceiver(screen)
    }
}

private class LyricLineView(context: Context, private val detached: () -> Unit) : View(context), Runnable {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        style = Paint.Style.FILL
    }
    private lateinit var track: StatusLyricTrack
    lateinit var style: StatusLyricStyle
        private set
    private var textInset = 0f
    private var offset = 0L
    private var rate = 1.0
    private var index = -1
    private var textWidth = 0f
    private var baseline = 0f
    private var sampledAt = 0L
    private var position = 0L
    var lineHeight = 0
        private set

    fun configure(track: StatusLyricTrack, style: StatusLyricStyle, offset: Long, rate: Double) {
        this.track = track
        this.style = style
        this.offset = offset
        this.rate = rate.coerceIn(0.5, 2.0)
        paint.color = runCatching { Color.parseColor(style.color) }.getOrDefault(Color.WHITE)
        paint.textSize = style.size * resources.displayMetrics.density
        // Preserve the baseline and scrolling bounds for existing overlay positions.
        textInset = paint.textSize * 0.12f
        val metrics = paint.fontMetrics
        lineHeight = ceil(metrics.bottom - metrics.top + 2 * textInset).toInt()
        baseline = (lineHeight - metrics.ascent - metrics.descent) / 2f
        restart()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        restart()
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        // A different app may temporarily hide overlays without detaching them.
        restart(visibility)
    }

    private fun restart(visibility: Int = windowVisibility) {
        removeCallbacks(this)
        if (isAttachedToWindow && visibility == VISIBLE) {
            index = -1
            run()
        }
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(this)
        super.onDetachedFromWindow()
        detached()
    }

    override fun run() {
        position = PhoneControls.positionMs() + offset
        sampledAt = SystemClock.uptimeMillis()
        val nextIndex = track.lineAt(position)
        if (index != nextIndex) {
            index = nextIndex
            textWidth = paint.measureText(track.lines[index])
            invalidate()
        } else if (textWidth > width - textInset * 2) invalidate()
        // Wake at the next cue. A bounded recheck covers single-track loops and buffering.
        val remaining = track.times.getOrNull(index + 1)?.minus(position) ?: 2000L
        postDelayed(this, (remaining / rate).toLong().coerceIn(75L, 1000L))
    }

    override fun onDraw(canvas: Canvas) {
        if (index < 0) return
        val overflow = textWidth + 2 * textInset - width
        var x = if (style.leftAlign) textInset else (width - textWidth) / 2
        if (overflow > 0) {
            val start = track.times[index]
            val end = track.times.getOrNull(index + 1) ?: (start + 7000L)
            val duration = (end - start).coerceAtLeast(1)
            val elapsed = position - start + (SystemClock.uptimeMillis() - sampledAt) * rate
            val progress = ((elapsed / duration - 0.1) / 0.8).coerceIn(0.0, 1.0)
            x = textInset - overflow * progress.toFloat()
            if (progress < 1 && elapsed >= 0) postInvalidateDelayed(33)
        }
        canvas.drawText(track.lines[index], x, baseline, paint)
    }
}
