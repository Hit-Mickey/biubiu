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
import androidx.core.graphics.ColorUtils
import kotlin.math.ceil
import kotlin.math.min

/** A single touch-through line owned by the existing media service. */
internal class StatusLyricsWindow(private val service: PlaybackService) {
    private val context = if (Build.VERSION.SDK_INT >= 30) {
        val display = service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
        service.createDisplayContext(display).createWindowContext(LayoutParams.TYPE_APPLICATION_OVERLAY, null)
    } else service
    private val manager = context.getSystemService(WindowManager::class.java)
    private val line = LyricLineView(context)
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
    private val ops = service.getSystemService(AppOpsManager::class.java)
    private val permission = AppOpsManager.OnOpChangedListener { _, _ ->
        // Revocation may happen while the WebView is in the background.
        main.post { if (!closed) refresh() }
    }
    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_SCREEN_OFF) remove() else refresh()
        }
    }

    init {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= 33) service.registerReceiver(screen, filter, Context.RECEIVER_NOT_EXPORTED)
        else service.registerReceiver(screen, filter)
        runCatching { ops.startWatchingMode(AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, service.packageName, permission) }
    }

    fun sync(track: StatusLyricTrack, style: StatusLyricStyle, offset: Long, rate: Double) {
        line.configure(track, style, offset, rate)
        refresh()
    }

    private fun refresh() {
        if (!service.getSystemService(PowerManager::class.java).isInteractive ||
            service.getSystemService(KeyguardManager::class.java).isKeyguardLocked ||
            !Settings.canDrawOverlays(service)) {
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
        try {
            if (!added) {
                manager.addView(line, params)
                added = true
            } else if (changed) manager.updateViewLayout(line, params)
        } catch (e: RuntimeException) {
            // Permission can be revoked between canDrawOverlays and addView.
            remove()
            Log.w("BiuBiu", "Unable to attach status lyrics", e)
        }
    }

    private fun remove() {
        if (!added) return
        added = false
        runCatching { manager.removeViewImmediate(line) }
    }

    fun close() {
        closed = true
        runCatching { ops.stopWatchingMode(permission) }
        remove()
        service.unregisterReceiver(screen)
    }
}

private class LyricLineView(context: Context) : View(context), Runnable {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        strokeJoin = Paint.Join.ROUND
    }
    private lateinit var track: StatusLyricTrack
    lateinit var style: StatusLyricStyle
        private set
    private var color = Color.WHITE
    private var outline = Color.BLACK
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
        color = runCatching { Color.parseColor(style.color) }.getOrDefault(Color.WHITE)
        outline = if (ColorUtils.calculateLuminance(color) > 0.3) Color.BLACK else Color.WHITE
        paint.textSize = style.size * resources.displayMetrics.density
        paint.strokeWidth = paint.textSize * 0.12f
        val metrics = paint.fontMetrics
        lineHeight = ceil(metrics.bottom - metrics.top + 2 * paint.strokeWidth).toInt()
        baseline = (lineHeight - metrics.ascent - metrics.descent) / 2f
        index = -1
        if (isAttachedToWindow) {
            removeCallbacks(this)
            run()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        run()
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(this)
        super.onDetachedFromWindow()
    }

    override fun run() {
        position = PhoneControls.positionMs() + offset
        sampledAt = SystemClock.uptimeMillis()
        val nextIndex = track.lineAt(position)
        if (index != nextIndex) {
            index = nextIndex
            textWidth = paint.measureText(track.lines[index])
            invalidate()
        } else if (textWidth > width - paint.strokeWidth * 2) invalidate()
        // Wake at the next cue. A bounded recheck covers single-track loops and buffering.
        val remaining = track.times.getOrNull(index + 1)?.minus(position) ?: 2000L
        postDelayed(this, (remaining / rate).toLong().coerceIn(75L, 1000L))
    }

    override fun onDraw(canvas: Canvas) {
        if (index < 0) return
        val padding = paint.strokeWidth
        val overflow = textWidth + 2 * padding - width
        var x = if (style.leftAlign) padding else (width - textWidth) / 2
        if (overflow > 0) {
            val start = track.times[index]
            val end = track.times.getOrNull(index + 1) ?: (start + 7000L)
            val duration = (end - start).coerceAtLeast(1)
            val elapsed = position - start + (SystemClock.uptimeMillis() - sampledAt) * rate
            val progress = ((elapsed / duration - 0.1) / 0.8).coerceIn(0.0, 1.0)
            x = padding - overflow * progress.toFloat()
            if (progress < 1 && elapsed >= 0) postInvalidateDelayed(33)
        }
        val text = track.lines[index]
        paint.style = Paint.Style.STROKE
        paint.color = outline
        canvas.drawText(text, x, baseline, paint)
        paint.style = Paint.Style.FILL
        paint.color = color
        canvas.drawText(text, x, baseline, paint)
    }
}
