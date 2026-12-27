package com.hitmickey.biubiu

import org.json.JSONObject
import kotlin.math.roundToInt

internal data class StatusLyricStyle(
    val horizontal: Int = 50,
    val vertical: Int = 0,
    val width: Int = 200,
    val size: Float = 14f,
    val color: String = "#ffffff",
    val leftAlign: Boolean = false,
    val hideInPlayer: Boolean = true,
) {
    fun widthPx(screen: Int, density: Float) = (width * density).roundToInt().coerceAtMost(screen)
    fun leftPx(screen: Int, density: Float) = ((screen - widthPx(screen, density)) * horizontal / 100f).roundToInt()
}

internal class StatusLyricTrack(val id: String, val times: LongArray, val lines: Array<String>) {
    // Match the main player on backwards seeks, before the first cue and during gaps.
    fun lineAt(time: Long): Int {
        var lo = 0
        var hi = times.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (times[mid] <= time) lo = mid + 1 else hi = mid
        }
        return (lo - 1).coerceAtLeast(0)
    }
}

// The activity can change before the service starts. Keep only the current song, never a Context.
internal class StatusLyricsState {
    var appVisible = false
    var inPlayer = false
    var enabled = false
        set(value) {
            field = value
            if (!value) {
                track = null
                offset = 0L
            }
        }
    var hideTranslation = false
    var style = StatusLyricStyle()
    var track: StatusLyricTrack? = null
    var offset = 0L

    fun visibleTrack(id: String, playing: Boolean): StatusLyricTrack? {
        if (!enabled || !playing || (appVisible && inPlayer && style.hideInPlayer)) return null
        return track?.takeIf { it.id == id && it.times.isNotEmpty() }
    }

    fun update(args: JSONObject) {
        when (val kind = args.getString("kind")) {
            "style", "preferences" -> {
                val data = args.getJSONObject("style")
                hideTranslation = data.optBoolean("hideTranslation")
                style = StatusLyricStyle(
                    horizontal = data.getInt("horizontal").coerceIn(0, 100),
                    vertical = data.getInt("vertical").coerceIn(0, 200),
                    width = data.getInt("width").coerceIn(60, 600),
                    size = data.getDouble("size").toFloat().coerceIn(8f, 30f),
                    color = data.getString("color"),
                    leftAlign = data.getBoolean("leftAlign"),
                    hideInPlayer = data.getBoolean("hideInPlayer"),
                )
                inPlayer = args.getBoolean("inPlayer")
                if (kind == "style") enabled = true
            }
            "track" -> {
                val id = args.optString("id")
                val rows = args.getJSONArray("rows")
                val count = rows.length().coerceAtMost(5000)
                track = if (id.isBlank() || count == 0) null else StatusLyricTrack(
                    id, LongArray(count) { rows.getJSONArray(it).getLong(0) },
                    Array(count) { rows.getJSONArray(it).getString(1) },
                )
            }
            "offset" -> offset = args.getLong("offset")
            "disable" -> enabled = false
        }
    }
}
