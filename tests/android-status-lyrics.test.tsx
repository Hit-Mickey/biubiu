import { act } from "react";
import { createRoot } from "react-dom/client";

import { addToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type EventCallback } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TrackLyrics } from "@/components/lyrics/use-track-lyrics";

import StatusLyricsOutput, { useStatusLyricsControls } from "@/components/lyrics/status-lyrics-output";
import { statusLyricsSheet } from "@/components/lyrics/status-lyrics-sheet";
import { parseLyrics } from "@/components/lyrics/timeline";
import { defaultStatusStyle, useStatusLyrics } from "@/store/status-lyrics";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@heroui/react", () => ({ addToast: vi.fn(), Button: "button", closeToast: vi.fn() }));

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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  async function mountCardControls() {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const unlisten = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(unlisten);
    function Controls() {
      return useStatusLyricsControls(true, true) ? "on" : "off";
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Controls />));
    const [event, listener] = vi.mocked(listen).mock.calls[0];
    expect(event).toBe("android://status-lyrics");
    const receive = (payload: boolean | null) => (listener as EventCallback<boolean | null>)({ event, id: 1, payload });
    return { root, container, receive, unlisten };
  }

  it("accepts media card changes while disabled and persists the explicit state without asking for permission", async () => {
    useStatusLyrics.getState().update({ horizontal: 24, hideTranslation: true });
    const { root, container, receive, unlisten } = await mountCardControls();
    expect(container.textContent).toBe("off");
    expect(payloads()).toEqual([
      { kind: "preferences", style: { ...defaultStatusStyle, horizontal: 24, hideTranslation: true }, inPlayer: true },
    ]);
    await act(async () => {
      receive(true);
      receive(true);
    });
    expect(container.textContent).toBe("on");
    expect(JSON.parse(localStorage.getItem("android-status-lyrics")!)).toMatchObject({ state: { enabled: true } });
    await act(async () => receive(false));
    expect(container.textContent).toBe("off");
    expect(api.mock.calls.every(([name]) => name === "android_status_lyrics")).toBe(true);
    await act(async () => root.unmount());
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("offers overlay permission once on foreground return and only opens settings on request", async () => {
    const { root, receive } = await mountCardControls();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    receive(null);
    receive(null);
    expect(addToast).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expect(addToast).toHaveBeenCalledTimes(1);
    const [{ title, endContent }] = vi.mocked(addToast).mock.calls[0];
    expect(title).toBe("歌词需要悬浮窗权限");
    expect(api.mock.calls.every(([name]) => name === "android_status_lyrics")).toBe(true);
    const button = endContent as React.ReactElement<{ onPress: () => void }>;
    await act(async () => button.props.onPress());
    expect(api).toHaveBeenCalledWith("android_status_lyrics_permission", { request: true });
    await act(async () => root.unmount());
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

  it("ignores a failed permission check and a stale result from before an app switch", async () => {
    useStatusLyrics.setState({ enabled: true });
    const root = createRoot(document.createElement("div"));
    api.mockRejectedValueOnce(new Error("bridge not ready"));
    await act(async () => root.render(<StatusLyricsOutput id="one" lyrics={trackLyrics()} inPlayer={false} />));
    expect(useStatusLyrics.getState().enabled).toBe(true);
    let resolveOld!: (allowed: boolean) => void;
    api.mockReturnValueOnce(new Promise<boolean>(resolve => (resolveOld = resolve)));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
      resolveOld(false);
    });
    expect(useStatusLyrics.getState().enabled).toBe(true);
    await act(async () => root.unmount());
  });

  it("keeps current cues through a reload but clears them when the sheet is really empty", async () => {
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    await act(async () => root.render(<StatusLyricsOutput id="one" lyrics={lyrics} inPlayer={false} />));
    const before = payloads();
    await act(async () =>
      root.render(<StatusLyricsOutput id="one" lyrics={{ ...lyrics, isLoading: true }} inPlayer={false} />),
    );
    expect(payloads()).toEqual(before);
    await act(async () =>
      root.render(
        <StatusLyricsOutput
          id="one"
          lyrics={{ ...lyrics, getSheet: () => ({ ...sheet, lines: [] }) }}
          inPlayer={false}
        />,
      ),
    );
    expect(payloads().at(-1)).toEqual({ kind: "track", id: "one", rows: [] });
    await act(async () => root.unmount());
  });

  it("retries a transient update, replaces stale data and cancels retries on exit", async () => {
    vi.useFakeTimers();
    useStatusLyrics.setState({ enabled: true });
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    const render = (offset: number) =>
      act(async () => root.render(<StatusLyricsOutput id="one" lyrics={{ ...lyrics, offset }} inPlayer={false} />));
    await render(0);
    api.mockRejectedValueOnce(new Error("temporarily offline"));
    await render(100);
    await vi.advanceTimersByTimeAsync(300);
    expect(payloads().slice(-2)).toEqual([
      { kind: "offset", offset: 100 },
      { kind: "offset", offset: 100 },
    ]);
    expect(useStatusLyrics.getState().enabled).toBe(true);
    api.mockRejectedValueOnce(new Error("temporarily offline"));
    await render(200);
    await render(300);
    await vi.advanceTimersByTimeAsync(3000);
    expect(payloads().slice(-2)).toEqual([
      { kind: "offset", offset: 200 },
      { kind: "offset", offset: 300 },
    ]);
    api.mockRejectedValueOnce(new Error("temporarily offline"));
    await render(400);
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(3000);
    expect(payloads().at(-1)).toEqual({ kind: "disable" });
  });

  it("bounds retries while the bridge is down and resumes the pending update on return", async () => {
    vi.useFakeTimers();
    useStatusLyrics.setState({ enabled: true });
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    await act(async () => root.render(<StatusLyricsOutput id="one" lyrics={lyrics} inPlayer={false} />));
    api.mockRejectedValue(new Error("bridge unavailable"));
    await act(async () => root.render(<StatusLyricsOutput id="two" lyrics={lyrics} inPlayer={false} />));
    const before = payloads().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(payloads()).toHaveLength(before + 3);
    expect(useStatusLyrics.getState().enabled).toBe(true);
    api.mockResolvedValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(payloads()).toHaveLength(before + 4);
    expect(payloads().at(-1)).toEqual({ kind: "track", id: "two", rows: statusLyricsSheet(sheet.lines, false) });
    await act(async () => root.unmount());
  });

  it("leaves file tracks to the service when the WebView wakes up and keeps live offset edits scoped", async () => {
    const root = createRoot(document.createElement("div"));
    const lyrics = trackLyrics();
    await act(async () =>
      root.render(
        <StatusLyricsOutput
          nativeTrack
          id="one"
          lyrics={{ ...lyrics, isLoading: true, hasCache: false }}
          inPlayer={false}
        />,
      ),
    );
    await act(async () =>
      root.render(<StatusLyricsOutput nativeTrack id="two" lyrics={{ ...lyrics, offset: 150 }} inPlayer />),
    );
    expect(lyrics.getSheet).not.toHaveBeenCalled();
    expect(payloads()).not.toContainEqual(expect.objectContaining({ kind: "track" }));
    expect(payloads()).not.toContainEqual({ kind: "offset", id: "one", offset: 0 });
    expect(payloads()).toContainEqual({ kind: "offset", id: "two", offset: 150 });
    await act(async () => root.render(<StatusLyricsOutput id="online" lyrics={lyrics} inPlayer={false} />));
    expect(payloads()).toContainEqual({ kind: "track", id: "online", rows: statusLyricsSheet(sheet.lines, false) });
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
