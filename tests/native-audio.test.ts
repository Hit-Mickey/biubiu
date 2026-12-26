import { afterEach, expect, it, vi } from "vitest";

import { NativeAudioAdapter, type NativeAudioStateSnapshot } from "@/bridge/native-audio";

const { handlers, invoke } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    handlers.set(name, callback);
    return () => handlers.delete(name);
  },
}));

function state(timeline: number, currentTime: number): NativeAudioStateSnapshot {
  return {
    timeline,
    src: "biu-webdav://audio/list/song",
    currentTime,
    duration: 120,
    isPlaying: true,
    volume: 1,
    muted: false,
    rate: 1,
    looping: false,
  };
}
const send = (name: string, payload: unknown) => handlers.get("audio://" + name)!({ payload });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  handlers.clear();
  invoke.mockReset();
});

it.each(["empty", "already repaired"])("restores a native WebDAV resume record with an %s queue", async queue => {
  vi.resetModules();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const track = { id: "new", title: "Song", artist: "Artist", duration: 120.02, hasCover: true };
  const src = "biu-webdav://audio/list/new";
  const resume = {
    playId: "old",
    webDavListId: "list",
    title: "Song",
    duration: 120,
    position: 33,
    volume: 0.6,
    isMuted: false,
    playMode: 1,
    rate: 1,
  };
  vi.stubGlobal("electron", {
    getWebDavLibrary: async () => ({ lists: [{ id: "list", tracks: [track] }] }),
    getWebDavTrackMetadata: async () => track,
    getStore: async () => undefined,
  });
  invoke.mockImplementation(async command => {
    if (command === "audio_get_state") return { ...state(0, 0), isPlaying: false, src: "", duration: 0 };
    if (command === "store_get") return resume;
    if (command === "audio_play") return { ...state(1, 33), src };
  });
  localStorage.removeItem("play-current-time");
  localStorage.removeItem("play-list-store");
  if (queue === "already repaired") {
    const list = [
      { id: "new", source: "webdav", type: "audio", webDavListId: "list", title: "Song", duration: track.duration },
    ];
    localStorage.setItem("play-list-store", JSON.stringify({ version: 0, state: { list, playId: "new" } }));
  }
  try {
    const { usePlayList } = await import("@/store/play-list");
    const player = usePlayList.getState();
    await player.init();
    expect(player.getPlayItem()?.id).toBe("new");
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "audio_play")).toHaveLength(0);
    await player.togglePlay();
    expect(invoke).toHaveBeenCalledWith("audio_play", expect.objectContaining({ src, startSecs: 33 }));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "audio_play")).toHaveLength(1);
    expect(usePlayList.getState().isPlaying).toBe(true);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("audio_sync_queue", {
        snapshot: expect.objectContaining({ playId: "new", list: [expect.objectContaining({ audioUrl: src })] }),
      }),
    );
  } finally {
    localStorage.removeItem("play-current-time");
    localStorage.removeItem("play-list-store");
  }
});

it("ignores late progress, errors and end notifications after a seek or a native track switch", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(performance, "now").mockReturnValue(10);
  const audio = new NativeAudioAdapter();
  await vi.waitFor(() => expect(handlers.size).toBe(4));
  audio.adoptSnapshot(state(2, 10));
  const ended = vi.fn();
  audio.onended = ended;
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  audio.currentTime = 30;
  audio.currentTime = 55;
  expect(invoke).toHaveBeenLastCalledWith("audio_seek", { src: audio.src, positionSecs: 55 });
  first.resolve();
  await first.promise;
  expect(audio.seeking).toBe(true);
  send("state", state(3, 30));
  send("state", state(4, 55));
  expect(audio.currentTime).toBe(55);
  last.resolve();
  await last.promise;
  expect(audio.seeking).toBe(false);
  send("progress", state(3, 31));
  send("error", { timeline: 3, code: 3 });
  send("ended", { timeline: 2 });
  expect(audio.currentTime).toBe(55);
  expect(audio.error).toBeNull();
  expect(ended).not.toHaveBeenCalled();
  send("progress", state(4, 56));
  expect(audio.currentTime).toBe(56);
  audio.adoptSnapshot({ ...state(5, 1), src: "file:///new.flac" });
  send("progress", state(4, 57));
  expect(audio.currentTime).toBe(1);
  audio.src = "file:///another.flac";
  expect(audio.currentTime).toBe(0);
  expect(audio.paused).toBe(true);
});

it("bounds interpolation while buffering, then follows the actual output clock", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const audio = new NativeAudioAdapter();
  await vi.waitFor(() => expect(handlers.size).toBe(4));
  audio.adoptSnapshot(state(1, 10));
  now.mockReturnValue(20_000);
  expect(audio.currentTime).toBeLessThanOrEqual(10.2);
  send("state", { ...state(1, 10.1), isPlaying: false });
  send("progress", state(1, 14));
  expect(audio.currentTime).toBe(10.1);
});
