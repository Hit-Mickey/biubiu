package com.hitmickey.biubiu

/** Whole lines only. Word animation remains in the player, outside the background service. */
internal object StatusLyricsParser {
    private const val MAX_LINES = 5000
    private const val MAX_TEXT = 512 * 1024
    private const val CLOCK = """(\d{1,4}):([0-5]?\d)(?:[.:](\d{1,6}))?"""
    private val stamp = Regex("""\[$CLOCK\]""")
    private val words = Regex("""\[$CLOCK\]|<$CLOCK>""")
    private val offsetTag = Regex("""(?im)^[ \t]*\[offset:\s*([+-]?\d{1,8})\s*][ \t]*$""")
    private val metadata = Regex("""(?i)^\[[a-z][\w-]*:[^\]]*]$""")
    private val yrc = Regex("""^\[(\d{1,9}),\d{1,9}]""")
    private val yrcWord = Regex("""\(\d{1,9},\d{1,9},\d+\)""")

    private class Cue(val text: String, var translation: String? = null)

    private fun cues(raw: String, companions: Boolean): Map<Long, Cue> {
        val rows = sortedMapOf<Long, Cue>()
        val offset = offsetTag.find(raw)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
        val starts = ArrayList<Long>()
        for (source in raw.take(MAX_TEXT).lineSequence()) {
            val line = source.trim().trimStart('\uFEFF')
            if (line.isEmpty() || metadata.matches(line) || line.startsWith("{\"t\"")) continue
            if (rows.size >= MAX_LINES) break
            var pos = 0
            while (true) {
                val tag = stamp.matchAt(line, pos) ?: break
                if (pos == 0) starts.clear()
                val (_, min, sec, fraction) = tag.groupValues
                val time = min.toLong() * 60000 + sec.toLong() * 1000 + fraction.padEnd(3, '0').take(3).toLong()
                if (starts.size < MAX_LINES - rows.size) starts.add((time - offset).coerceAtLeast(0))
                pos = tag.range.last + 1
            }
            val body = if (pos != 0) {
                words.replace(line.substring(pos), "").trim()
            } else {
                val row = yrc.find(line)
                if (row == null) {
                    if (companions) for (time in starts) {
                        val cue = rows[time] ?: continue
                        if (cue.translation == null && line != cue.text) cue.translation = line
                    }
                    continue
                }
                starts.clear()
                starts.add((row.groupValues[1].toLong() - offset).coerceAtLeast(0))
                yrcWord.replace(line.substring(row.range.last + 1), "").trim()
            }
            if (body.isEmpty()) continue
            for (time in starts) {
                val cue = rows[time]
                if (cue == null) rows[time] = Cue(body)
                else if (companions && cue.translation == null && body != cue.text) cue.translation = body
            }
        }
        return rows
    }

    fun parse(id: String, raw: String, translation: String, hideTranslation: Boolean): StatusLyricTrack? {
        val original = cues(raw, !hideTranslation)
        if (original.isEmpty()) return null
        val times = LongArray(original.size)
        val lines = Array(original.size) { "" }
        val translated = if (!hideTranslation && translation.isNotBlank()) cues(translation, false) else emptyMap()
        val plain = if (!hideTranslation && translated.isEmpty() && translation.isNotBlank())
            translation.lineSequence().take(original.size + 1).toList().takeIf { it.size == original.size } else null
        var remaining = MAX_TEXT
        var i = 0
        for ((time, cue) in original) {
            times[i] = time
            val extra = translated[time]?.text ?: plain?.get(i)?.trim() ?: cue.translation
            // Repeated timestamps can share a long string. Bound new concatenations too.
            lines[i++] = if (!extra.isNullOrEmpty() && !cue.text.endsWith(extra) &&
                cue.text.length + extra.length + 1 <= remaining) {
                remaining -= cue.text.length + extra.length + 1
                cue.text + "\u3000" + extra
            } else cue.text
        }
        return StatusLyricTrack(id, times, lines)
    }
}
