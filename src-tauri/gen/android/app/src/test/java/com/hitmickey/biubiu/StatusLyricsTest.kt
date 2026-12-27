package com.hitmickey.biubiu

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class StatusLyricsTest {
    private val track = StatusLyricTrack("A", longArrayOf(800, 2500, 6100), arrayOf("A", "B", "C"))

    @Test fun parsesEmbeddedLinesOnTheServiceClockWithoutThePlayer() {
        val raw = "[offset:250]\n[00:04.0][00:00.900]First<00:02> line\n译文\n[00:03.00]\n[00:07.01]Second\n[00:07.01]第二句"
        val parsed = requireNotNull(StatusLyricsParser.parse("A", raw, "", false))
        assertEquals(listOf(650L, 3750L, 6760L), parsed.times.toList())
        assertEquals(listOf("First line　译文", "First line　译文", "Second　第二句"), parsed.lines.toList())
        assertEquals(0, parsed.lineAt(3300))
        val hidden = requireNotNull(StatusLyricsParser.parse("A", raw, "", true))
        assertEquals(listOf("First line", "First line", "Second"), hidden.lines.toList())
    }

    @Test fun matchesSavedTranslationAndYrcAndIgnoresUntimedText() {
        val raw = "[1000,2000](1000,1000,0)One(2000,1000,0) two\n[00:05]Last"
        val parsed = requireNotNull(StatusLyricsParser.parse("A", raw, "[00:01]一二\n[00:05]末", false))
        assertEquals(listOf("One two　一二", "Last　末"), parsed.lines.toList())
        assertNull(StatusLyricsParser.parse("A", "[ar:author]\nplain text", "", false))
    }

    @Test fun boundsRepeatedCuesAndKeepsOnlyTheActiveTrack() {
        val raw = (0..5100).joinToString("") { "[${it}:00]" } + "test"
        val result = requireNotNull(StatusLyricsParser.parse("A", raw, "", false))
        assertEquals(5000, result.lines.size)
        assertSame(result.lines.first(), result.lines.last())
    }

    @Test fun keepsLastLineAndHandlesBackwardSeeks() {
        assertEquals(0, track.lineAt(-200))
        assertEquals(0, track.lineAt(2499))
        assertEquals(1, track.lineAt(2500))
        assertEquals(2, track.lineAt(20000))
        assertEquals(1, track.lineAt(6000))
    }

    @Test fun hidesOnPauseAndOnlyInTheVisiblePlayer() {
        val state = StatusLyricsState()
        state.track = track
        assertNull(state.visibleTrack("A", true))
        state.enabled = true
        assertNull(state.visibleTrack("B", true))
        assertNull(state.visibleTrack("A", false))
        assertSame(track, state.visibleTrack("A", true))
        state.appVisible = true
        state.inPlayer = true
        assertNull(state.visibleTrack("A", true))
        state.appVisible = false
        assertSame(track, state.visibleTrack("A", true))
        state.appVisible = true
        state.style = state.style.copy(hideInPlayer = false)
        assertSame(track, state.visibleTrack("A", true))
        state.track = null
        assertNull(state.visibleTrack("A", true))
    }

    @Test fun disablingFromTheCardReleasesCuesWithoutResettingPreferences() {
        val state = StatusLyricsState()
        val style = StatusLyricStyle(width = 240, leftAlign = true)
        state.style = style
        state.hideTranslation = true
        state.enabled = true
        state.offset = 100L
        state.track = track
        state.enabled = false
        assertNull(state.track)
        assertEquals(0L, state.offset)
        state.enabled = true
        assertNull(state.visibleTrack("A", true))
        assertEquals(style, state.style)
        assertEquals(true, state.hideTranslation)
    }

    @Test fun constrainsOverlayToTheScreenOnRotation() {
        val style = StatusLyricStyle(width = 200)
        assertEquals(600, style.widthPx(1080, 3f))
        assertEquals(240, style.leftPx(1080, 3f))
        assertEquals(480, style.copy(horizontal = 100).leftPx(1080, 3f))
        assertEquals(0, style.copy(horizontal = 0).leftPx(1080, 3f))
        assertEquals(500, style.widthPx(500, 3f))
        assertEquals(0, style.leftPx(500, 3f))
    }
}
