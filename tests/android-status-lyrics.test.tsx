import { act } from "react";
import { createRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TrackLyrics } from "@/components/lyrics/use-track-lyrics";

import StatusLyricsOutput from "@/components/lyrics/status-lyrics-output";
import { statusLyricsSheet } from "@/components/lyrics/status-lyrics-sheet";
import { parseLyrics } from "@/components/lyrics/timeline";
import { defaultStatusStyle, useStatusLyrics } from "@/store/status-lyrics";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@heroui/react", () => ({ addToast: vi.fn() }));

const api = vi.mocked(invoke);
const payloads = () =>
  api.mock.calls
    .filter(([name]) => name === "android_status_lyrics")
    .map(([, args]) => args && "payload" in args && args.payload);
const sheet = parseLyrics({ lyrics: "[00:01]First line\n[00:01]第一句\n[00:03]Second line", tLyrics: "[00:03]第二句" });

function trackLyrics(): TrackLyrics {
  return {
    getSheet: vi.fn(() => sheet),
    isLoading: false,
    hasCache: true,
    offset: 0,
    fontSize: 20,
    preview: vi.fn(),
    commit: vi.fn(),
  };
}

describe("Android status lyrics", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useStatusLyrics.setState({ enabled: false, style: defaultStatusStyle });
    api.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("only requests permission on manual enable and keeps the feature off on refusal", async () => {
    expect(api).not.toHaveBeenCalled();
    const { toggle } = useStatusLyrics.getState();
    api.mockResolvedValueOnce(false);
    await toggle(true);
    expect(api).toHaveBeenCalledWith("android_status_lyrics_permission", { request: true });
    expect(useStatusLyrics.getState()).toMatchObject({ enabled: false, requesting: false });
    await toggle(true);
    expect(useStatusLyrics.getState().enabled).toBe(true);
    await toggle(false);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("sends only timed text and respects translations at matching timestamps", () => {
    expect(statusLyricsSheet(sheet.lines, false)).toEqual([
      [1000, "First line　第一句"],
      [3000, "Second line　第二句"],
    ]);
    expect(statusLyricsSheet(sheet.lines, true)).toEqual([
      [1000, "First line"],
      [3000, "Second line"],
    ]);
    expect(
      statusLyricsSheet(
        [
          { time: 5, text: "a" },
          { time: 5, text: "b" },
          { time: 6, text: " " },
        ],
        false,
      ),
    ).toEqual([[5, "a　b"]]);
    expect(statusLyricsSheet(parseLyrics({ lyrics: "无时间轴" }).lines, false)).toEqual([]);
  });

  it("turns off after permission is revoked without opening Android settings again", async () => {
    useStatusLyrics.setState({ enabled: true });
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    await act(async () => root.render(<StatusLyricsOutput id="one" lyrics={lyrics} inPlayer={false} />));
    api.mockResolvedValueOnce(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(useStatusLyrics.getState().enabled).toBe(false);
    expect(api).not.toHaveBeenCalledWith("android_status_lyrics_permission", { request: true });
    await act(async () => root.unmount());
  });

  it("reuses a song across position and player changes, clears stale cues and releases the overlay on exit", async () => {
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    await act(async () => root.render(<StatusLyricsOutput id="one" lyrics={lyrics} inPlayer={false} />));
    expect(api).toHaveBeenCalledWith("android_status_lyrics_permission", { request: false });
    expect(payloads()).toContainEqual({ kind: "track", id: "one", rows: statusLyricsSheet(sheet.lines, false) });
    await act(async () => {
      useStatusLyrics.getState().update({ horizontal: 24, leftAlign: true });
      root.render(<StatusLyricsOutput id="one" lyrics={{ ...lyrics, offset: -500 }} inPlayer />);
    });
    expect(lyrics.getSheet).toHaveBeenCalledTimes(1);
    expect(lyrics.getSheet).toHaveBeenCalledWith(false);
    expect(payloads()).toContainEqual({ kind: "offset", offset: -500 });
    expect(payloads()).toContainEqual({
      kind: "style",
      inPlayer: true,
      style: { ...defaultStatusStyle, horizontal: 24, leftAlign: true },
    });
    await act(async () =>
      root.render(<StatusLyricsOutput id="two" lyrics={{ ...lyrics, isLoading: true }} inPlayer />),
    );
    expect(payloads()).toContainEqual({ kind: "track", id: "two", rows: [] });
    await act(async () => root.unmount());
    expect(payloads().at(-1)).toEqual({ kind: "disable" });
  });
});
