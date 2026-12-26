import { describe, expect, test, beforeEach, vi } from "vitest";

import type { ToViewVideoItem } from "@/service/history-toview-list";

import { PlayMode } from "@/common/constants/audio";
import { getDashUrl } from "@/common/utils/audio";
import { setPlaybackVolume, stepPlaybackVolume, togglePlaybackMute } from "@/common/utils/playback-volume";
import { toPlayItem } from "@/pages/later/play-item";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { pauseForSleep, usePlayList } from "@/store/play-list";

vi.mock("@/common/utils/audio", () => ({
  getAudioUrl: vi.fn(async () => ({ audioUrl: "https://audio.test/a.mp3", isLossless: false })),
  getDashUrl: vi.fn(async () => ({
    audioUrl: "https://video.test/a.mp3",
    videoUrl: "https://video.test/v.mp4",
    isLossless: false,
  })),
  getMVUrl: vi.fn(async () => ({
    audioUrl: "https://video.test/a.mp3",
    videoUrl: "https://video.test/v.mp4",
    isLossless: false,
  })),
  isUrlValid: vi.fn(url => typeof url === "string" && url.length > 0),
}));

vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async ({ sid }) => ({
    data: {
      id: sid,
      uid: 1,
      uname: "owner",
      author: "owner",
      title: "audio-title",
      cover: "https://cover.test/c.png",
      intro: "",
      crtype: 1,
      duration: 123,
      passtime: Date.now(),
      curtime: Date.now(),
      aid: 0,
    },
  })),
}));

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => ({
    data: {
      aid: 100,
      title: "mv-title",
      pic: "https://cover.test/m.png",
      owner: { name: "owner", mid: 1 },
      pages: [
        { cid: 11, page: 1, part: "p1", duration: 60, first_frame: "https://ff.test/1.png" },
        { cid: 12, page: 2, part: "p2", duration: 60, first_frame: "https://ff.test/2.png" },
      ],
    },
  })),
}));

vi.mock("@/service/click-interface-click-web-h5", () => ({ postClickInterfaceClickWebH5: vi.fn() }));
vi.mock("@/service/click-interface-web-heartbeat", () => ({ postClickInterfaceWebHeartbeat: vi.fn() }));

vi.mock("@heroui/react", async () => {
  const actual: any = await vi.importActual("@heroui/react");
  return { ...actual, addToast: vi.fn() };
});

beforeEach(() => {
  vi.clearAllMocks();
  usePlayList.getState().clear();
});

describe("play-list store", () => {
  test("initial state", () => {
    const s = usePlayList.getState();
    expect(s.isPlaying).toBe(false);
    expect(s.isMuted).toBe(false);
    expect(s.volume).toBe(0.5);
    expect(s.playMode).toBe(PlayMode.Loop);
    expect(s.rate).toBe(1);
    expect(s.list.length).toBe(0);
  });

  test("init sets audio props and handlers", async () => {
    const s = usePlayList.getState();
    await s.init();
    const audio = s.getAudio();
    expect(audio.volume).toBe(0.5);
    expect(audio.muted).toBe(false);
    expect(audio.playbackRate).toBe(1);
    expect(typeof audio.onplay).toBe("function");
  });

  test("setVolume, setRate, setPlayMode", async () => {
    const s = usePlayList.getState();
    await s.init();
    s.setVolume(0.8);
    s.setRate(1.25);
    s.togglePlayMode();
    s.togglePlayMode();
    const audio = s.getAudio();
    expect(usePlayList.getState().volume).toBe(0.8);
    expect(audio.volume).toBe(0.8);
    expect(usePlayList.getState().rate).toBe(1.25);
    expect(audio.playbackRate).toBe(1.25);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(audio.loop).toBe(true);
  });

  test("volume button actions share mute restore, slider and wheel behavior", async () => {
    await usePlayList.getState().init();
    const audio = usePlayList.getState().getAudio();
    setPlaybackVolume(0.73);
    togglePlaybackMute();
    expect(audio.muted).toBe(true);
    togglePlaybackMute();
    expect(audio.muted).toBe(false);
    expect(audio.volume).toBe(0.73);
    stepPlaybackVolume(0.05);
    expect(audio.volume).toBe(0.78);
    setPlaybackVolume(0);
    expect(audio.muted).toBe(true);
    stepPlaybackVolume(0.05);
    expect(audio.muted).toBe(false);
    expect(audio.volume).toBe(0.05);
    stepPlaybackVolume(-0.05);
    expect(audio.muted).toBe(true);
    setPlaybackVolume(0.5);
  });

  test("play audio adds item and toggles playing", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.play({ type: "audio", sid: 101, title: "a", cover: "", ownerName: "", ownerMid: 0 });
    expect(usePlayList.getState().list.length).toBe(1);
    const id = usePlayList.getState().playId as string;
    expect(typeof id).toBe("string");
    const audio = s.getAudio();
    expect(audio.src).toContain("audio.test");
    expect(navigator.mediaSession.playbackState).toBe("playing");
  });

  test.each([
    [1, 77, false],
    [2, 77, true],
    [1, 0, true],
  ])("watch later with %i parts and cid %i requests details only when needed", async (videos, cid, needsDetails) => {
    const player = usePlayList.getState();
    await player.init();
    const track = toPlayItem({
      aid: 30,
      bvid: "BV17x411w7KC",
      videos,
      cid,
      title: "测试视频",
      duration: 70,
      pic: "https://cover.test/a.jpg",
      owner: { name: "测试作者", mid: 9 },
    } as ToViewVideoItem);
    await player.play(track);
    await vi.waitFor(() => expect(getDashUrl).toHaveBeenCalledWith(track.bvid, needsDetails ? "11" : "77"));
    expect(getWebInterfaceView).toHaveBeenCalledTimes(needsDetails ? 1 : 0);
    expect(player.getPlayItem()?.cid).toBe(needsDetails ? "11" : "77");
    expect(usePlayList.getState().list).toHaveLength(needsDetails ? 2 : 1);
  });

  test("plays the requested video part even when another part of the video is already queued", async () => {
    const player = usePlayList.getState();
    await player.init();
    const first = { type: "mv", title: "投稿", bvid: "BV17x411w7KC", cid: "11", totalPage: 2, pageIndex: 1 } as const;
    const second = { ...first, cid: "12", pageIndex: 2, pageTitle: "下半场", hasMultiPart: true };
    await player.play(first);
    const { handleSearchTrackAction } = await import("@/pages/search/video-list/menu");
    await handleSearchTrackAction("add-to-playlist", second);
    await player.addToNext(second);
    await handleSearchTrackAction("add-to-playlist", second);
    expect(usePlayList.getState().list.map(item => item.cid)).toEqual(["11", "12"]);
    await player.play(second);
    expect(player.getPlayItem()).toMatchObject({ cid: "12", pageIndex: 2, pageTitle: "下半场" });
    await vi.waitFor(() => expect(getDashUrl).toHaveBeenCalledWith(first.bvid, "12"));
    expect(getWebInterfaceView).not.toHaveBeenCalled();
  });

  test("plays and queues WebDAV tracks by their own IDs", async () => {
    const player = usePlayList.getState();
    await player.init();
    const first = {
      id: "dav-first",
      source: "webdav",
      type: "audio",
      title: "第一首",
      audioUrl: "biu-webdav://audio/list/first",
    } as const;
    const second = { ...first, id: "dav-second", title: "第二首", audioUrl: "biu-webdav://audio/list/second" };
    await player.play(first);
    player.addList([first, second]);
    expect(usePlayList.getState().list.map(item => item.id)).toEqual([first.id, second.id]);
    expect(player.getAudio().src).toBe(first.audioUrl);
    player.addToNext(second);
    await player.next();
    expect(player.getAudio().src).toBe(second.audioUrl);
    player.removeWebDavItems([second.id]);
    expect(usePlayList.getState().playId).toBe(first.id);
  });

  test("switching from a local song to a Bilibili video uses the selected part's duration", async () => {
    const player = usePlayList.getState();
    await player.init();
    // Fragmented DASH audio may have no duration in its container.
    const load = vi.spyOn(player.getAudio(), "load").mockImplementation(() => {});
    try {
      await player.playList([
        {
          type: "audio",
          source: "local",
          id: "local-180",
          title: "Local",
          audioUrl: "file:///test.wav",
          duration: 180,
        },
      ]);
      expect(usePlayList.getState().duration).toBe(180);
      await player.play({ type: "mv", title: "Video", bvid: "BV123" });
      await vi.waitFor(() => expect(usePlayList.getState().duration).toBe(60));
      expect(usePlayList.getState().getPlayItem()?.cid).toBe("11");
    } finally {
      load.mockRestore();
    }
  });

  test("switching to a queued WebDAV track plays once without showing an error toast", async () => {
    const { addToast } = await import("@heroui/react");
    const player = usePlayList.getState();
    await player.init();
    const first = {
      id: "dav-a",
      source: "webdav",
      type: "audio",
      title: "第一首",
      audioUrl: "biu-webdav://audio/list/a",
    } as const;
    const second = {
      id: "dav-b",
      source: "webdav",
      type: "audio",
      title: "第二首",
      audioUrl: "biu-webdav://audio/list/b",
    } as const;
    await player.playList([first, second]);
    const playSpy = vi.spyOn(player.getAudio(), "play");
    playSpy.mockClear();
    vi.mocked(addToast).mockClear();

    await player.play(second);
    expect(usePlayList.getState().playId).toBe(second.id);
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(addToast).not.toHaveBeenCalled();
    playSpy.mockRestore();
  });

  test("NativeAudioAdapter treats interrupted play as AbortError without emitting error", async () => {
    const firstCall = Promise.withResolvers<any>();
    const secondCall = Promise.withResolvers<any>();
    let playCalls = 0;
    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === "audio_play") {
        playCalls += 1;
        return playCalls === 1 ? firstCall.promise : secondCall.promise;
      }
      return Promise.resolve(0);
    });
    const prevInternals = (window as any).__TAURI_INTERNALS__;
    (window as any).__TAURI_INTERNALS__ = {
      invoke: invokeMock,
      transformCallback: () => 1,
    };
    try {
      const { NativeAudioAdapter } = await import("@/bridge/native-audio");
      const adapter = new NativeAudioAdapter();
      const onError = vi.fn();
      adapter.onerror = onError;
      adapter.src = "biu-webdav://audio/list/track";

      const p1 = adapter.play();
      const p2 = adapter.play();
      firstCall.reject(new Error("play interrupted"));
      secondCall.resolve({
        src: adapter.src,
        isPlaying: true,
        currentTime: 0,
        duration: 180,
        volume: 0.5,
        muted: false,
        rate: 1,
        looping: false,
      });

      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      await expect(p2).resolves.toBeUndefined();
      expect(adapter.paused).toBe(false);
      expect(adapter.error).toBeNull();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      (window as any).__TAURI_INTERNALS__ = prevInternals;
    }
  });

  test("playlist enqueue can distinguish expanded video parts without changing legacy whole-video matching", async () => {
    const { compactPlayData, trackKey } = await import("@/store/desktop-playlists/tracks");
    const player = usePlayList.getState();
    const first = { type: "mv", bvid: "BV17x411w7KC", cid: "11", title: "P1", totalPage: 2 } as const;
    const second = { ...first, cid: "12", title: "P2" };
    await player.playList([first]);
    player.addList([second]);
    expect(usePlayList.getState().list).toHaveLength(1);
    player.addList([first, second, second], row => {
      const track = compactPlayData(row);
      return track && trackKey(track);
    });
    expect(usePlayList.getState().list.map(row => row.cid)).toEqual(["11", "12"]);
  });

  test("playList sets list and next/prev in sequence", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    const firstId = usePlayList.getState().playId as string;
    await s.next();
    const secondId = usePlayList.getState().playId as string;
    expect(secondId).not.toBe(firstId);
    await s.prev();
    expect(usePlayList.getState().playId).toBe(firstId);
  });

  test("sleep pause also stops a stream that finishes resolving after the deadline, until an explicit play", async () => {
    const player = usePlayList.getState();
    await player.init();
    const { getAudioUrl } = await import("@/common/utils/audio");
    const stream = Promise.withResolvers<Awaited<ReturnType<typeof getAudioUrl>>>();
    vi.mocked(getAudioUrl).mockReturnValueOnce(stream.promise);
    await player.playList([{ type: "audio", sid: 102, title: "slow" }]);
    pauseForSleep();
    stream.resolve({ audioUrl: "https://audio.test/slow", audioCodecs: "", isLossless: false, mirrors: [] });
    await vi.waitFor(() => expect(player.getAudio().src).toBe("https://audio.test/slow"));
    expect(player.getAudio().paused).toBe(true);
    await player.togglePlay();
    expect(player.getAudio().paused).toBe(false);
  });

  test("explicitly enqueueing a named playlist into an empty queue does not start it", async () => {
    const player = usePlayList.getState();
    await player.init();
    player.addList([{ type: "audio", sid: 5, title: "queued" }], item => String(item.sid));
    expect(usePlayList.getState().list).toHaveLength(1);
    expect(usePlayList.getState().playId).toBeUndefined();
    expect(player.getAudio().paused).toBe(true);
    await player.togglePlay();
    expect(usePlayList.getState().playId).toBe(usePlayList.getState().list[0].id);
  });

  test("random mode keeps pages order", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "mv", bvid: "BVx", title: "m1" }]);
    const mv = usePlayList.getState().list[0];
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    const pages = await getWebInterfaceView({ bvid: mv.bvid as string });
    usePlayList.setState(() => ({
      list: pages.data.pages.map(p => ({
        id: `${p.page}-id`,
        type: "mv",
        bvid: mv.bvid,
        aid: "100",
        cid: String(p.cid),
        title: "mv-title",
        cover: "",
        ownerName: "owner",
        ownerMid: 1,
        hasMultiPart: true,
        pageIndex: p.page,
        pageTitle: p.part,
        pageCover: p.first_frame,
        totalPage: pages.data.pages.length,
        duration: p.duration,
      })),
      playId: "1-id",
    }));
    s.togglePlayMode();
    s.setShouldKeepPagesOrderInRandomPlayMode(true);
    await s.next();
    expect(usePlayList.getState().playId).toBe("2-id");
  });

  test("addToNext inserts after current", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 10, title: "a10" }]);
    const currentId = usePlayList.getState().playId as string;
    await s.addToNext({ type: "audio", sid: 20, title: "a20" });
    const idx = usePlayList.getState().list.findIndex(i => i.id === currentId);
    const nextItem = usePlayList.getState().list[idx + 1];
    expect(usePlayList.getState().nextId).toBe(nextItem.id);
    expect(nextItem.sid).toBe(20);
  });

  test("addList deduplicates and preserves playing item", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 1, title: "a1" }]);
    await s.addList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 3, title: "a3" },
    ]);
    expect(usePlayList.getState().list.some(i => i.sid === 1)).toBe(true);
    expect(usePlayList.getState().list.some(i => i.sid === 3)).toBe(true);
    const newId = usePlayList.getState().playId as string;
    const newItem = usePlayList.getState().list.find(i => i.id === newId);
    expect(newItem?.sid).toBe(1);
  });

  test("del removes by id and clear works", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    const otherId = usePlayList.getState().list.find(i => i.sid === 2)?.id as string;
    await s.del(otherId);
    expect(usePlayList.getState().list.some(i => i.id === otherId)).toBe(false);
    s.clear();
    expect(usePlayList.getState().list.length).toBe(0);
    expect(usePlayList.getState().playId).toBeUndefined();
  });

  test("play handles data fetch failure gracefully", async () => {
    const s = usePlayList.getState();
    await s.init();
    // Mock getWebInterfaceView to return empty/error structure
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView).mockResolvedValueOnce({ code: -1 } as any);

    // This should not crash
    await s.play({ type: "mv", bvid: "BV_fail", title: "fail" });
    expect(usePlayList.getState().list.length).toBe(0);
  });

  test("addToNext handles data fetch failure gracefully", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 1, title: "a1" }]);

    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView).mockResolvedValueOnce({ code: -1 } as any);

    await s.addToNext({ type: "mv", bvid: "BV_fail", title: "fail" });
    expect(usePlayList.getState().list.length).toBe(1);
  });

  test("does not rewrite the saved queue when only playback state changes", () => {
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      // The setup has already saved the current queue and settings.
      usePlayList.setState({ isPlaying: true });
      usePlayList.setState({ isPlaying: false });
      expect(write).not.toHaveBeenCalled();

      usePlayList.getState().setVolume(0.25);
      expect(write).toHaveBeenCalledOnce();
      expect(JSON.parse(localStorage.getItem("play-list-store")!)).toMatchObject({ state: { volume: 0.25 } });
    } finally {
      write.mockRestore();
    }
  });

  test.each(["http://127.0.0.1:3333/webdav/audio/list/song?token=old", undefined])(
    "resumes from the WebDAV IDs after clearing cached audio and restarting (saved URL %s)",
    async audioUrl => {
      localStorage.setItem(
        "play-list-store",
        JSON.stringify({
          version: 0,
          state: {
            list: [
              {
                id: "song",
                title: "Remote",
                type: "audio",
                source: "webdav",
                webDavListId: "list",
                duration: 120,
                audioUrl,
              },
            ],
            playId: "song",
          },
        }),
      );
      localStorage.setItem("play-current-time", "32");
      vi.resetModules();
      const { usePlayList: restored } = await import("@/store/play-list");
      const player = restored.getState();
      try {
        await player.init();
        await player.togglePlay();
        expect(player.getAudio().src).toBe("biu-webdav://audio/list/song");
        expect(player.getAudio().currentTime).toBe(32);
        expect(restored.getState().isPlaying).toBe(true);
        player.seek(0);
        const { usePlayProgress } = await import("@/store/play-progress");
        usePlayProgress.getState().saveCurrentTime();
        expect(localStorage.getItem("play-current-time")).toBe("0");
      } finally {
        player.clear();
        localStorage.removeItem("play-current-time");
      }
    },
  );

  test("repairs stale WebDAV selections on startup, persists them and resumes without autoplay", async () => {
    const song = {
      id: "old",
      webDavListId: "list",
      type: "audio",
      source: "webdav",
      title: "Song",
      ownerName: "Artist",
      duration: 120,
      audioUrl: "file:///cache/old",
      cover: "biu-webdav://cover/list/old",
    };
    const track = { id: "new", title: "Song", artist: "Artist", duration: 120.02, hasCover: true, lossless: true };
    const list = [song, { ...song, title: "Next", id: "old-next" }];
    localStorage.setItem(
      "play-list-store",
      JSON.stringify({ version: 0, state: { list, playId: "old", nextId: "old-next" } }),
    );
    localStorage.setItem("play-current-time", "32");
    vi.resetModules();
    const { usePlayList: restored } = await import("@/store/play-list");
    const player = restored.getState();
    const getWebDavLibrary = vi.fn().mockResolvedValue({
      lists: [{ id: "list", tracks: [track, { ...track, id: "new-next", title: "Next" }] }],
    });
    vi.stubGlobal("electron", { getWebDavLibrary, getWebDavTrackMetadata: vi.fn().mockResolvedValue(track) });
    try {
      await player.init();
      expect(player.getAudio().src).toBe("");
      expect(player.getAudio().paused).toBe(true);
      expect(restored.getState()).toMatchObject({ playId: "new", nextId: "new-next", duration: 120.02 });
      expect(player.getPlayItem()).toMatchObject({
        audioUrl: "biu-webdav://audio/list/new",
        cover: "biu-webdav://cover/list/new",
        isLossless: true,
      });
      expect(JSON.parse(localStorage.getItem("play-list-store")!)).toMatchObject({
        state: { playId: "new", nextId: "new-next" },
      });
      await player.togglePlay();
      expect(player.getAudio().src).toBe("biu-webdav://audio/list/new");
      expect(player.getAudio().currentTime).toBe(32);
      expect(getWebDavLibrary).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      player.clear();
      localStorage.removeItem("play-current-time");
    }
  });

  test("keeps a single WebDAV load in flight and drops stale loading state when skipping", async () => {
    const player = usePlayList.getState();
    await player.init();
    const song = { id: "first", title: "Song", source: "webdav", type: "audio", webDavListId: "list" } as const;
    let finish!: () => void;
    const stalled = new Promise<void>(resolve => {
      finish = resolve;
    });
    const play = vi.spyOn(player.getAudio(), "play").mockReturnValueOnce(stalled);
    try {
      await player.play(song);
      expect(usePlayList.getState().isWebDavLoading).toBe(true);
      await player.togglePlay();
      expect(play).toHaveBeenCalledOnce();
      await player.play({ ...song, title: "Second", id: "second" });
      finish();
      await vi.waitFor(() => expect(usePlayList.getState().isWebDavLoading).toBe(false));
      expect(player.getAudio().src).toBe("biu-webdav://audio/list/second");
      expect(play).toHaveBeenCalledTimes(2);
    } finally {
      finish();
      play.mockRestore();
    }
  });

  test("retries a missing WebDAV ID only once at the same position when the index changes after startup", async () => {
    const { addToast } = await import("@heroui/react");
    const player = usePlayList.getState();
    await player.init();
    await player.play({
      id: "old",
      source: "webdav",
      type: "audio",
      title: "Song",
      webDavListId: "list",
      duration: 120,
    });
    const audio = player.getAudio();
    audio.pause();
    audio.currentTime = 42;
    const play = vi
      .spyOn(audio, "play")
      .mockRejectedValueOnce(new DOMException("未找到 WebDAV 歌曲", "NotSupportedError"));
    const track = { id: "new", title: "Song", duration: 120 };
    const getWebDavLibrary = vi.fn().mockResolvedValue({ lists: [{ id: "list", tracks: [track] }] });
    vi.stubGlobal("electron", { getWebDavLibrary, getWebDavTrackMetadata: vi.fn().mockResolvedValue(track) });
    try {
      await player.togglePlay();
      expect(play).toHaveBeenCalledTimes(2);
      expect(audio.src).toBe("biu-webdav://audio/list/new");
      expect(audio.currentTime).toBe(42);
      expect(getWebDavLibrary).toHaveBeenCalledOnce();
      expect(addToast).not.toHaveBeenCalled();
    } finally {
      play.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test.each([
    ["未找到 WebDAV 歌曲", "这条播放记录已失效，请从远程列表重新选择歌曲", 1],
    ["未找到对应的 WebDAV 列表", "找不到这首歌所属的 WebDAV 列表", 0],
    ["音频加载超时", "WebDAV 音频加载超时，请稍后重试", 0],
  ])("reports %s once without replaying a missing or unrelated file", async (failure, title, reads) => {
    const { addToast } = await import("@heroui/react");
    const player = usePlayList.getState();
    await player.init();
    await player.play({
      id: "old",
      source: "webdav",
      type: "audio",
      title: "Song",
      webDavListId: "list",
      duration: 120,
    });
    const audio = player.getAudio();
    audio.pause();
    const play = vi.spyOn(audio, "play").mockRejectedValue(new DOMException(failure, "NotSupportedError"));
    const getWebDavLibrary = vi.fn().mockResolvedValue({
      lists: [{ id: "other", tracks: [{ id: "new", title: "Song", duration: 120 }] }],
    });
    vi.stubGlobal("electron", { getWebDavLibrary });
    try {
      await player.togglePlay();
      expect(getWebDavLibrary).toHaveBeenCalledTimes(reads);
      expect(play).toHaveBeenCalledOnce();
      expect(usePlayList.getState()).toMatchObject({ playId: "old", isPlaying: false });
      expect(addToast).toHaveBeenCalledOnce();
      expect(addToast).toHaveBeenCalledWith({ title, color: "danger" });
    } finally {
      play.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test("does not switch back to a stale WebDAV selection after the user changes songs", async () => {
    const { addToast } = await import("@heroui/react");
    const player = usePlayList.getState();
    await player.init();
    const song = {
      id: "old",
      source: "webdav",
      type: "audio",
      title: "Song",
      webDavListId: "list",
      duration: 120,
    } as const;
    await player.play(song);
    const audio = player.getAudio();
    audio.pause();
    const play = vi
      .spyOn(audio, "play")
      .mockRejectedValueOnce(new DOMException("未找到 WebDAV 歌曲", "NotSupportedError"));
    let complete!: () => void;
    const wait = new Promise<void>(resolve => {
      complete = resolve;
    });
    const getWebDavLibrary = vi.fn(async () => {
      await wait;
      return { lists: [{ id: "list", tracks: [{ id: "new", title: "Song", duration: 120 }] }] };
    });
    vi.stubGlobal("electron", { getWebDavLibrary });
    try {
      const pending = player.togglePlay();
      await vi.waitFor(() => expect(getWebDavLibrary).toHaveBeenCalledOnce());
      await player.play({ ...song, title: "Chosen", id: "chosen" });
      complete();
      await pending;
      expect(audio.src).toBe("biu-webdav://audio/list/chosen");
      expect(play).toHaveBeenCalledTimes(2);
      expect(addToast).not.toHaveBeenCalled();
    } finally {
      complete();
      play.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test("restores a saved queue and seek position before loading the media", async () => {
    const audioUrl = "file:///music/track.wav";
    localStorage.setItem(
      "play-list-store",
      JSON.stringify({
        version: 0,
        state: {
          list: [{ id: "saved-song", type: "audio", source: "local", title: "Saved song", duration: 123, audioUrl }],
          playId: "saved-song",
        },
      }),
    );
    localStorage.setItem("play-current-time", "17");

    vi.resetModules();
    const { usePlayList: restored } = await import("@/store/play-list");
    const { usePlayProgress } = await import("@/store/play-progress");
    const player = restored.getState();
    try {
      await player.init();
      expect(restored.getState().duration).toBe(123);
      expect(usePlayProgress.getState().currentTime).toBe(17);
      expect(player.getAudio().src).toBe("");

      player.seek(29);
      await player.togglePlay();
      expect(player.getAudio().src).toBe(audioUrl);
      expect(player.getAudio().currentTime).toBe(29);
      expect(restored.getState().isPlaying).toBe(true);
    } finally {
      player.clear();
      localStorage.removeItem("play-current-time");
    }
  });
});
