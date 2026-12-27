package com.hitmickey.biubiu

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class StatusLyricsTest {
    private val track = StatusLyricTrack("A", longArrayOf(800, 2500, 6100), arrayOf("A", "B", "C"))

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
