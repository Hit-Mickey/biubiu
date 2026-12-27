import { afterEach, expect, it, vi } from "vitest";

import { NativeAudioAdapter, type NativeAudioStateSnapshot, type NativeQueueSnapshot } from "@/bridge/native-audio";
import { PlayMode } from "@/common/constants/audio";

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
const queueCalls = (): NativeQueueSnapshot[] =>
  invoke.mock.calls.filter(([command]) => command === "audio_sync_queue").map(([, args]) => args.snapshot);

async function localQueue(snap: NativeAudioStateSnapshot, sync = async () => {}) {
  vi.resetModules();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("electron", { getStore: async () => undefined });
  const list = ["a", "b", "c"].map(id => ({
    id,
    source: "local",
    type: "audio",
    title: id,
    duration: 120,
    audioUrl: `file:///${id}.flac`,
  }));
  localStorage.setItem("play-list-store", JSON.stringify({ version: 0, state: { list, playId: "a", nextId: "b" } }));
  let timeline = snap.timeline;
  invoke.mockImplementation(async (command, args) => {
    if (command === "audio_get_state") return snap;
    if (command === "audio_play") return { ...state(++timeline, 0), src: args.src };
    if (command === "audio_sync_queue") return sync();
  });
  const { usePlayList } = await import("@/store/play-list");
  await usePlayList.getState().init();
  return usePlayList;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  handlers.clear();
  invoke.mockReset();
  localStorage.removeItem("play-current-time");
  localStorage.removeItem("play-list-store");
  localStorage.removeItem("play-list-store-queue");
});

it("orders the initial full queue before coalesced cursor updates and sends [] for a clear", async () => {
  const first = Promise.withResolvers<void>();
  const store = await localQueue({ ...state(0, 0), src: "", isPlaying: false }, () => first.promise);
  const player = store.getState();
  expect(player.volume).toBe(0.5);
  expect(queueCalls()).toHaveLength(1);
  expect(queueCalls()[0].list?.map(track => track.id)).toEqual(["a", "b", "c"]);
  expect(queueCalls()[0]).toMatchObject({ playId: "a", nextId: "b" });
  await player.next();
  await player.playListItem("c");
  player.togglePlayMode();
  player.setShouldKeepPagesOrderInRandomPlayMode(false);
  await Promise.resolve();
  expect(queueCalls()).toHaveLength(1);
  first.resolve();
  await vi.waitFor(() => expect(queueCalls()).toHaveLength(2));
  expect(queueCalls()[1]).not.toHaveProperty("list");
  expect(queueCalls()[1]).toMatchObject({
    playId: "c",
    nextId: undefined,
    playMode: PlayMode.Random,
    randomOffset: expect.any(Number),
    shouldKeepPagesOrderInRandomPlayMode: false,
  });
  player.setVolume(0.2);
  player.setRate(1.25);
  await Promise.resolve();
  expect(queueCalls()).toHaveLength(2);
  await player.del("a");
  await vi.waitFor(() => expect(queueCalls()[2]?.list?.map(track => track.id)).toEqual(["b", "c"]));
  player.clear();
  await vi.waitFor(() => expect(queueCalls()[3]?.list).toEqual([]));
});

it("resends a failed full snapshot with the latest selection before using lightweight updates", async () => {
  const first = Promise.withResolvers<void>();
  const sync = vi.fn(async () => {}).mockReturnValueOnce(first.promise);
  const store = await localQueue({ ...state(0, 0), src: "", isPlaying: false }, sync);
  await store.getState().next();
  first.reject(new Error("IPC failed"));
  await vi.waitFor(() => expect(queueCalls()).toHaveLength(2));
  expect(queueCalls()[1].list).toHaveLength(3);
  expect(queueCalls()[1].playId).toBe("b");
  await store.getState().next();
  await vi.waitFor(() => expect(queueCalls()).toHaveLength(3));
  expect(queueCalls()[2].playId).toBe("c");
  expect(queueCalls()[2]).not.toHaveProperty("list");
});

it("keeps WebDAV switches lightweight when the same metadata has missing optional tags", async () => {
  vi.resetModules();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("electron", {
    getStore: async () => undefined,
    getWebDavTrackMetadata: async (_listId: string, id: string) => ({ title: id, duration: 120, hasCover: false }),
  });
  const list = ["one", "two"].map(id => ({
    id,
    title: id,
    source: "webdav",
    type: "audio",
    webDavListId: "list",
    duration: 120,
  }));
  localStorage.setItem("play-list-store", JSON.stringify({ version: 0, state: { list, playId: "one" } }));
  invoke.mockImplementation(async (command, args) => {
    if (command === "audio_get_state") return { ...state(0, 0), src: "", isPlaying: false };
    if (command === "audio_play") return { ...state(1, 0), src: args.src };
  });
  const { usePlayList } = await import("@/store/play-list");
  const player = usePlayList.getState();
  await player.init();
  await player.next();
  await vi.waitFor(() => expect(usePlayList.getState().isPlaying).toBe(true));
  expect(usePlayList.getState().list).toBe(player.list);
  expect(queueCalls()).toHaveLength(2);
  expect(queueCalls()[1].playId).toBe("two");
  expect(queueCalls()[1]).not.toHaveProperty("list");
  const fileTags = { id: "one", webDavListId: "list", title: "Embedded", cover: "biu-webdav://cover/list/one" };
  send("track-changed", { ...state(2, 0), playId: "one", src: "biu-webdav://audio/list/one", fileTags });
  send("file-tags", { ...fileTags, webDavListId: "other", title: "Unrelated" });
  expect(usePlayList.getState().list[0]).toMatchObject(fileTags);
});

it("publishes a paused system seek without starting playback or sending a second seek", async () => {
  const snap = { ...state(1, 12), src: "file:///a.flac", playId: "a", isPlaying: false, queueReady: true };
  const store = await localQueue(snap);
  const position = vi.spyOn(navigator.mediaSession, "setPositionState");
  const { usePlayProgress } = await import("@/store/play-progress");
  send("state", { ...snap, timeline: 2, currentTime: 75.25 });
  send("progress", state(1, 13));
  expect(store.getState().getAudio().paused).toBe(true);
  expect(usePlayProgress.getState().currentTime).toBe(75.25);
  expect(position).toHaveBeenLastCalledWith({ duration: 120, position: 75.25, playbackRate: 1 });
  expect(invoke.mock.calls.some(([cmd]) => cmd === "audio_play" || cmd === "audio_seek")).toBe(false);
});

it("bounds system media actions and ignores duplicate pause requests", async () => {
  const actions = vi.spyOn(navigator.mediaSession, "setActionHandler");
  const store = await localQueue({ ...state(1, 12), src: "file:///a.flac", playId: "a", isPlaying: false });
  const action = (name: MediaSessionAction, details = {}) => {
    const handler = actions.mock.calls.find(([key]) => key === name)?.[1];
    if (!handler) throw new Error("Missing media handler " + name);
    handler({ action: name, ...details });
  };
  action("pause");
  action("seekto", { seekTime: 14.125 });
  expect(store.getState().getAudio().currentTime).toBe(14.125);
  action("seekbackward", { seekOffset: 30 });
  expect(store.getState().getAudio().currentTime).toBe(0);
  action("seekforward", { seekOffset: 180 });
  expect(store.getState().getAudio().currentTime).toBe(120);
  await Promise.resolve();
  expect(invoke.mock.calls.some(([cmd]) => cmd === "audio_play")).toBe(false);
  expect(store.getState().getAudio().paused).toBe(true);
});

it("applies local tags after automatic handoff without replaying, resending the queue or taking late artwork", async () => {
  const snap = { ...state(1, 30), src: "file:///a.flac", playId: "a", queueReady: true };
  const store = await localQueue(snap);
  send("track-changed", { ...snap, timeline: 2, playId: "b", src: "file:///b.flac", currentTime: 0 });
  send("file-tags", { id: "b", artist: "Singer", album: "Record", title: "Title", cover: "biu-local://cover/b" });
  send("file-tags", { id: "a", cover: "biu-local://cover/a" });
  expect(store.getState().list[1]).toMatchObject({
    ownerName: "Singer",
    album: "Record",
    title: "Title",
    cover: "biu-local://cover/b",
  });
  expect(store.getState().list[0].cover).toBeUndefined();
  await vi.waitFor(() => expect(queueCalls()).toHaveLength(2));
  expect(queueCalls()[1]).not.toHaveProperty("list");
  expect(invoke.mock.calls.some(([command]) => command === "audio_play")).toBe(false);
});

it("picks up the current native tags when a hidden player missed the switch and the artwork event", async () => {
  const listeners = vi.spyOn(document, "addEventListener");
  const snapshot = { ...state(3, 8), playId: "a", src: "file:///a.flac", queueReady: true };
  const store = await localQueue(snapshot);
  const resume = listeners.mock.calls.find(([name]) => name === "visibilitychange")?.[1];
  expect(typeof resume).toBe("function");
  const tags = { id: "b", title: "Background", artist: "Tester", album: "B", cover: "biu-local://cover/b" };
  Object.assign(snapshot, { timeline: 4, playId: "b", src: "file:///b.flac", fileTags: tags });
  await (resume as () => Promise<void>)();
  expect(store.getState().playId).toBe("b");
  expect(store.getState().getPlayItem()).toMatchObject({
    title: tags.title,
    ownerName: tags.artist,
    cover: tags.cover,
  });
  expect(invoke.mock.calls.some(([command]) => command === "audio_play")).toBe(false);
});

it.each([true, false])("adopts mini player controls and consumed nextId with a loaded decoder = %s", async loaded => {
  localStorage.setItem("play-current-time", "35");
  const snap = {
    ...state(8, 40),
    src: loaded ? "file:///b.flac" : "",
    isPlaying: loaded,
    playId: "b",
    nextId: null,
    queueReady: true,
    playMode: PlayMode.Random,
    randomOffset: 2,
    volume: 0.7,
    rate: 1.5,
  };
  const store = await localQueue(snap);
  const { usePlayProgress } = await import("@/store/play-progress");
  expect(usePlayProgress.getState().currentTime).toBe(loaded ? 40 : 35);
  expect(store.getState()).toMatchObject({ playId: "b", nextId: undefined, isPlaying: loaded, volume: 0.7, rate: 1.5 });
  expect(queueCalls()[0]).toMatchObject({ playId: "b", nextId: undefined, randomOffset: 2 });
  expect(invoke).not.toHaveBeenCalledWith("store_get", { name: "playback-resume" });
  send("track-changed", { ...snap, timeline: 9, playId: "c", nextId: "a", src: "file:///c.flac", currentTime: 3 });
  await vi.waitFor(() => expect(queueCalls()).toHaveLength(2));
  expect(queueCalls()[1]).toMatchObject({ playId: "c", nextId: "a" });
  expect(queueCalls()[1]).not.toHaveProperty("list");
  expect(usePlayProgress.getState().currentTime).toBe(3);
  expect(invoke.mock.calls.some(([command]) => command === "audio_play")).toBe(false);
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

it("freezes the displayed position without pausing, then resumes from the decoder clock", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const audio = new NativeAudioAdapter();
  await vi.waitFor(() => expect(handlers.size).toBe(4));
  audio.adoptSnapshot(state(3, 52));
  const pause = vi.fn();
  audio.onpause = pause;
  send("progress", { ...state(3, 52), buffering: true });
  now.mockReturnValue(8_000);
  expect(audio.currentTime).toBe(52);
  expect(audio.paused).toBe(false);
  expect(pause).not.toHaveBeenCalled();
  send("progress", { ...state(3, 52.1), buffering: false });
  now.mockReturnValue(8_100);
  expect(audio.currentTime).toBeCloseTo(52.2);
  send("progress", { ...state(3, 52.2), buffering: true });
  send("state", { ...state(3, 52.2), isPlaying: false });
  send("progress", state(3, 53));
  expect(audio.currentTime).toBe(52.2);
  expect(audio.paused).toBe(true);
  expect(audio.buffering).toBe(false);
});
