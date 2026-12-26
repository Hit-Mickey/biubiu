import { afterEach, expect, it, vi } from "vitest";

import { PlayMode } from "@/common/constants/audio";

vi.mock("@/store/desktop-playlists/database", () => ({
  transaction: async (_mode: string, run: (db: unknown) => Promise<unknown>) =>
    run({ get: async () => undefined, clear: vi.fn(), put: vi.fn() }),
}));

const controlsKey = "play-list-store";
const queueKey = "play-list-store-queue";
const track = (id: string) => ({
  id,
  type: "audio" as const,
  source: "local" as const,
  title: `Track ${id}`,
  duration: 123,
  audioUrl: `file:///music/${id}.flac`,
});

async function reload() {
  vi.resetModules();
  return (await import("@/store/play-list")).usePlayList;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(controlsKey);
  localStorage.removeItem(queueKey);
  localStorage.removeItem("play-current-time");
});

it("writes 10,000 tracks once across volume, rate, mode, selection and duration changes", async () => {
  const store = await reload();
  const player = store.getState();
  await player.init();
  const list = Array.from({ length: 10_000 }, (_, index) => track(String(index)));
  const write = vi.spyOn(Storage.prototype, "setItem");
  store.setState({ list });
  for (let i = 1; i <= 100; i++) player.setVolume(i / 100);
  player.toggleMute();
  player.setRate(1.25);
  player.togglePlayMode();
  player.setShouldKeepPagesOrderInRandomPlayMode(false);
  await player.playListItem("9998");
  store.setState({ nextId: "9999" });
  await player.next();
  store.setState({ duration: 127.5 });
  const queueWrites = () => write.mock.calls.filter(([name]) => name === queueKey);
  expect(queueWrites()).toHaveLength(1);
  expect(write.mock.calls.every(([key, value]) => key === queueKey || value.length < 300)).toBe(true);
  expect(JSON.parse(localStorage.getItem(controlsKey)!)).toEqual({
    version: 0,
    state: {
      volume: 1,
      isMuted: true,
      rate: 1.25,
      playMode: PlayMode.Random,
      shouldKeepPagesOrderInRandomPlayMode: false,
      playId: "9999",
      duration: 127.5,
    },
  });
  const restored = await reload();
  expect(restored.getState().list).toHaveLength(10_000);
  expect(restored.getState().getPlayItem()).toEqual(track("9999"));
  restored.getState().setVolume(0.5);
  expect(queueWrites()).toHaveLength(1);
  restored.setState(state => {
    state.list[0].title = "Edited";
  });
  expect(queueWrites()).toHaveLength(2);
  expect(JSON.parse(localStorage.getItem(queueKey)!)).toHaveProperty("0.title", "Edited");
  restored.persist.clearStorage();
  expect(localStorage.getItem(controlsKey)).toBeNull();
  expect(localStorage.getItem(queueKey)).toBeNull();
});

it("prefers imported v0 data to a stale queue and preserves usable local, WebDAV and video fields", async () => {
  const remote = {
    type: "audio",
    source: "webdav",
    id: "remote",
    webDavListId: "lib",
    title: "Remote",
    ownerName: "Artist",
    isLossless: true,
    cover: "biu-webdav://cover/lib/remote",
    audioUrl: "http://127.0.0.1:1234/old",
  };
  const video = {
    type: "mv",
    id: "video",
    bvid: "BV1234567890",
    aid: "123",
    cid: "456",
    title: "Video",
    pageTitle: "Part 2",
    pageIndex: 2,
    totalPage: 3,
    playCount: 25,
    isDolby: true,
    audioUrl: "https://media.test/audio",
  };
  const fallback = {
    ...remote,
    id: "old",
    webDavListId: undefined,
    audioUrl: "biu-webdav://audio/lib/old",
    cover: "https://media.test/cover",
  };
  const list = [track("local"), remote, { ...video, videoUrl: "unused" }, fallback];
  const controls = { playId: "local", nextId: "remote", playMode: PlayMode.Sequence, rate: 1.5, isMuted: true };
  localStorage.setItem(queueKey, JSON.stringify([track("obsolete")]));
  localStorage.setItem(controlsKey, JSON.stringify({ version: 0, state: { ...controls, list } }));
  const store = await reload();
  expect(store.getState()).toMatchObject({ ...controls, volume: 0.5 });
  expect(store.getState().getPlayItem()).toEqual(track("local"));
  expect(JSON.parse(localStorage.getItem(controlsKey)!)).not.toHaveProperty("state.list");
  const serialized = localStorage.getItem(queueKey)!;
  expect(serialized).not.toContain("127.0.0.1");
  expect(serialized).not.toContain("videoUrl");
  expect(serialized).not.toContain("biu-webdav://cover/lib/remote");
  const restored = await reload();
  expect(restored.getState().list).toEqual([
    track("local"),
    { ...remote, audioUrl: "biu-webdav://audio/lib/remote" },
    video,
    fallback,
  ]);
  expect(restored.getState()).toMatchObject(controls);
  restored.getState().clear();
  expect((await reload()).getState().list).toEqual([]);
});

it("can migrate an inline queue when only one copy fits in storage", async () => {
  const list = [track("a")];
  localStorage.setItem(controlsKey, JSON.stringify({ version: 0, state: { list, volume: 0 } }));
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === queueKey && this.getItem(controlsKey)?.includes('"list"')) {
      throw new DOMException("full", "QuotaExceededError");
    }
    setItem.call(this, key, value);
  });
  const store = await reload();
  expect(store.getState().list).toEqual(list);
  expect(store.getState().volume).toBe(0);
  expect(JSON.parse(localStorage.getItem(queueKey)!)).toEqual(list);
  expect((await reload()).getState().list).toEqual(list);
});

it("round trips a library backup in order without selecting or starting a song", async () => {
  vi.stubGlobal("electron", {
    getStore: async () => undefined,
    setStore: async () => undefined,
    resolveLocalMusic: async () => [{ id: "local", path: "/music/local.flac" }],
  });
  const store = await reload();
  const { createBackup, parseBackup, restoreBackup } = await import("@/pages/settings/library-backup");
  const remote = { type: "audio", source: "webdav", webDavListId: "list", id: "song", title: "Song" } as const;
  store.setState({ list: [remote, track("local"), remote] });
  const backup = parseBackup(await createBackup());
  store.setState({ list: [track("other")], playId: "other" });
  await restoreBackup(backup);
  expect(store.getState().playId).toBeUndefined();
  expect(store.getState().getAudio().src).toBe("");
  const restored = await reload();
  expect(restored.getState().playId).toBeUndefined();
  expect(restored.getState().list.map(item => item.id)).toEqual(["song", "local", "song"]);
  expect(restored.getState().list[1].audioUrl).toBe("file:///music/local.flac");
});
