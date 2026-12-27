import { addToast } from "@heroui/react";
import { remove } from "es-toolkit/array";
import { uniqueId } from "es-toolkit/compat";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import type { WebDavList } from "@shared/webdav";

import { isTauriRuntime } from "@/bridge/env";
import {
  NativeAudioAdapter,
  type NativeAudioStateSnapshot,
  type NativeFileTags,
  type NativeQueueTrack,
  syncNativeMetadata,
  syncNativeQueue,
} from "@/bridge/native-audio";
import { getPlayModeList, PlayMode } from "@/common/constants/audio";
import { getAudioUrl, getDashUrl, isUrlValid } from "@/common/utils/audio";
import log from "@/common/utils/logger";
import { beginPlayReport, endPlayReport, reportHeartbeat } from "@/common/utils/play-report";
import { stripHtml } from "@/common/utils/str";
import { formatUrlProtocol } from "@/common/utils/url";
import { getAudioSongInfo } from "@/service/audio-song-info";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { webDavMediaUrl } from "@shared/webdav";

import { usePlayProgress } from "./play-progress";
import { createPlayListStorage } from "./play-queue-storage";
import { reconcileWebDavQueue } from "./webdav-queue";

export type PlayDataType = "mv" | "audio";
type PlaySource = "local" | "online" | "webdav";

export const isBilibiliSource = (source?: PlaySource) => source !== "local" && source !== "webdav";

export interface PlayData {
  id: string;
  /** 视频标题 */
  title: string;
  /** 类型 */
  type: PlayDataType;
  /** 视频id */
  bvid?: string;
  /** 音频id */
  sid?: number;
  /** 视频aid,部分视频操作需要，例如收藏 */
  aid?: string;
  /** 视频分集id */
  cid?: string;
  /** 视频封面 */
  cover?: string;
  /** UP name */
  ownerName?: string;
  album?: string;
  /** up mid */
  ownerMid?: number;
  playCount?: number;
  /** 是否为多集视频 */
  hasMultiPart?: boolean;
  /** 分集标题 */
  pageTitle?: string;
  /** 分集封面 */
  pageCover?: string;
  /** 分集id */
  pageIndex?: number;
  /** 视频总分集数 */
  totalPage?: number;
  /** 视频时长 单位为秒 */
  duration?: number;
  /** 视频音频url */
  audioUrl?: string;
  /** 视频url */
  videoUrl?: string;
  /** 是否为无损音频 */
  isLossless?: boolean;
  /** 是否为杜比音频 */
  isDolby?: boolean;
  /** 来源 */
  source?: PlaySource;
  webDavListId?: string;
}

interface State {
  // 播放/暂停
  isPlaying: boolean;
  isWebDavLoading: boolean;
  // 静音
  isMuted: boolean;
  // 音量 0-1
  volume: number;
  // 播放模式
  playMode: PlayMode;
  // 播放速率（0.5x - 2.0x）
  rate: number;
  // 总时长（秒）
  duration: number | undefined;
  /** 播放队列 */
  list: PlayData[];
  /** 当前播放视频id */
  playId?: string;
  /** 下一个播放视频id */
  nextId?: string;
  /** 是否在随机播放模式下保持视频分集顺序 */
  shouldKeepPagesOrderInRandomPlayMode: boolean;
}

export type PersistedPlayList = Omit<State, "isPlaying" | "isWebDavLoading">;

export interface PlayItem {
  type: PlayDataType;
  id?: string;
  source?: PlaySource;
  audioUrl?: string;
  webDavListId?: string;
  duration?: number;
  isLossless?: boolean;
  title: string;
  aid?: string;
  cid?: string;
  pageIndex?: number;
  pageTitle?: string;
  totalPage?: number;
  hasMultiPart?: boolean;
  bvid?: string;
  sid?: number;
  cover?: string;
  ownerName?: string;
  ownerMid?: number;
  playCount?: number;
}

interface Action {
  togglePlay: () => void;
  toggleMute: () => void;
  setVolume: (volume: number) => void; // 0-1
  togglePlayMode: () => void;
  setRate: (rate: number) => void; // 0.5-2.0
  seek: (s: number) => void;
  setShouldKeepPagesOrderInRandomPlayMode: (shouldKeep: boolean) => void;

  init: VoidFunction;
  play: (params: PlayItem) => Promise<void>;
  playListItem: (id: string) => Promise<void>;
  playList: (items: PlayItem[], playMode?: PlayMode) => Promise<void>;
  addToNext: (item: PlayItem) => void;
  addList: (items: PlayItem[], keyOf?: (item: PlayItem) => string | undefined) => void;
  delPage: (id: string) => void;
  del: (id: string) => void;
  removeWebDavItems: (ids: string[]) => void;
  clear: () => void;
  next: () => Promise<void>;
  prev: () => Promise<void>;

  getAudio: () => HTMLAudioElement;
  getPlayItem: () => PlayData | undefined;
}

const idGenerator = () => `${Date.now()}${uniqueId()}`;

function makeBiliQueueItem(item: PlayItem, title: string): PlayData {
  const cover = item.cover ? formatUrlProtocol(item.cover) : undefined;
  return {
    id: idGenerator(),
    type: item.type,
    title,
    bvid: item.bvid,
    sid: item.sid,
    cover,
    ownerName: item.ownerName,
    ownerMid: item.ownerMid,
    playCount: item.playCount,
    ...(item.type === "mv" &&
      (item.totalPage === 1 || item.pageIndex) &&
      item.cid && {
        aid: item.aid,
        cid: item.cid,
        duration: item.duration,
        pageIndex: item.pageIndex ?? 1,
        totalPage: item.totalPage,
        hasMultiPart: (item.totalPage ?? 1) > 1,
        pageTitle: item.pageTitle || title,
        pageCover: cover,
      }),
  };
}

const getMVData = async (bvid: string) => {
  const res = await getWebInterfaceView({ bvid });
  const hasMultiPart = (res?.data?.pages?.length ?? 0) > 1;

  return (
    res?.data?.pages?.map(item => ({
      id: idGenerator(),
      type: "mv" as PlayDataType,
      bvid,
      aid: String(res?.data?.aid),
      cid: String(item.cid),
      title: res?.data?.title,
      cover: formatUrlProtocol(res?.data?.pic),
      ownerName: res?.data?.owner?.name,
      ownerMid: res?.data?.owner?.mid,
      playCount: res?.data?.stat?.view,
      hasMultiPart,

      pageIndex: item.page,
      pageTitle: hasMultiPart ? item.part : res?.data?.title,
      pageCover: hasMultiPart
        ? formatUrlProtocol(item.first_frame || res?.data?.pic)
        : formatUrlProtocol(res?.data?.pic),
      totalPage: res?.data?.pages?.length,
      duration: item.duration,
    })) || []
  );
};

const getAudioData = async (sid: number) => {
  const res = await getAudioSongInfo({ sid });

  return [
    {
      id: idGenerator(),
      type: "audio" as PlayDataType,
      sid,
      title: res?.data?.title || "",
      cover: formatUrlProtocol(res?.data?.cover || ""),
      duration: res?.data?.duration || 0,
      ownerName: res?.data?.author || "",
      ownerMid: res?.data?.uid || 0,
      playCount: res?.data?.statistic?.play,
    },
  ];
};

const toastError = (title: string) => {
  addToast({
    title,
    color: "danger",
  });
};

const sanitizeTitle = (title: string) => stripHtml(title);

const handlePlayError = (error: any) => {
  if ((error as DOMException)?.name === "AbortError") return;
  const errorMsg = error?.message || error?.name || "";
  if (!errorMsg.includes("interrupted") && !errorMsg.includes("NotAllowed")) {
    toastError(error instanceof Error ? error.message : "获取播放链接失败");
  }
};

const updateMediaSession = ({ title, artist, cover }: { title: string; artist?: string; cover?: string }) => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      artwork: cover ? [{ src: cover }] : [],
    });
  }
  if (isTauriRuntime()) {
    const state = usePlayList.getState();
    syncNativeMetadata({
      playId: state.playId,
      title,
      artist,
      cover,
      duration: state.getPlayItem()?.duration || state.duration,
    });
  }
};

const createAudio = (): HTMLAudioElement => {
  if (isTauriRuntime()) {
    return new NativeAudioAdapter() as unknown as HTMLAudioElement;
  }
  const audio = new Audio();
  audio.preload = "metadata";
  audio.controls = false;
  audio.crossOrigin = "anonymous";
  return audio;
};

const audio = createAudio();

// Never reuse a cached path or a previous session's loopback URL.
function playbackUrl(item: PlayData) {
  if (item.source === "webdav" && item.webDavListId) return webDavMediaUrl("audio", item.webDavListId, item.id);
  return item.audioUrl;
}
let suppressNativeTrackSwitch = false;
let nativeTrackEventUnlisten: (() => void) | undefined;

async function readWebDavLists() {
  if (!window.electron?.getWebDavLibrary || !usePlayList.getState().list.some(item => item.source === "webdav")) return;
  try {
    // Read the local index only. Do not start a remote scan during startup.
    return (await window.electron.getWebDavLibrary()).lists;
  } catch {
    log.warn("读取 WebDAV 索引失败，暂时保留原播放队列");
  }
}

export function syncWebDavQueue(lists: WebDavList[], failedSrc?: string) {
  const state = usePlayList.getState();
  const patch = reconcileWebDavQueue(state, lists);
  if (!patch) return;
  const changed = patch.playId !== state.playId;
  // A refresh must not replace the source of a running or pending decoder.
  if (changed && audio.src && audio.src !== failedSrc) return;
  const current = changed ? patch.list.find(item => item.id === patch.playId) : undefined;
  const previous = suppressNativeTrackSwitch;
  suppressNativeTrackSwitch = true;
  try {
    usePlayList.setState({ ...patch, duration: current?.duration ?? state.duration });
  } finally {
    suppressNativeTrackSwitch = previous;
  }
  if (current) updateMediaSession({ title: current.title, artist: current.ownerName, cover: current.cover });
  return current;
}

// Share a single shuffle draw with the native preloader. Never copy or shuffle the queue.
let shuffle: { playId: string; length: number; offset: number } | undefined;
function shuffleOffset(playId: string, length: number) {
  if (shuffle?.playId !== playId || shuffle.length !== length) {
    shuffle = { playId, length, offset: 1 + Math.floor(Math.random() * (length - 1)) };
  }
  return shuffle.offset;
}

function nativeTrack(item: PlayData): NativeQueueTrack {
  return {
    id: item.id,
    title: item.title,
    type: item.type,
    source: item.source,
    bvid: item.bvid,
    aid: item.aid?.toString(),
    cid: item.cid,
    sid: item.sid,
    audioUrl: playbackUrl(item),
    cover: item.cover,
    ownerName: item.ownerName,
    pageTitle: item.pageTitle,
    pageCover: item.pageCover,
    pageIndex: item.pageIndex,
    totalPage: item.totalPage,
    duration: item.duration,
    webDavListId: item.webDavListId,
  };
}

let syncedList: PlayData[] | undefined;
let syncingList: PlayData[] | undefined;
let queueSyncPending = false;
let queueSyncRunning = false;
let queueHydrating = false;

function initializeAudio(init: () => Promise<void>) {
  return async () => {
    if (!isTauriRuntime()) return init();
    if (queueHydrating) return;
    // Reconcile resume IDs and adopt background playback before the first IPC.
    queueHydrating = true;
    try {
      await init();
    } finally {
      queueHydrating = false;
      scheduleNativeQueueSync();
    }
  };
}

function restoredNextId(state: State, playId: string, nextId?: string | null) {
  // Older engines did not report nextId. Do not replay a request already
  // consumed by the mini player while the main WebView was closed.
  if (nextId === undefined) return state.nextId === playId ? undefined : state.nextId;
  return nextId && state.list.some(item => item.id === nextId) ? nextId : undefined;
}

function scheduleNativeQueueSync() {
  if (!isTauriRuntime() || queueHydrating || queueSyncPending) return;
  queueSyncPending = true;
  // Coalesce synchronous edits, including clear + restore. A timer can be
  // suspended when Android backgrounds or the main window switches to mini.
  if (!queueSyncRunning) queueMicrotask(flushNativeQueue);
}

async function flushNativeQueue() {
  queueSyncRunning = true;
  let retry = true;
  while (queueSyncPending) {
    queueSyncPending = false;
    const s = usePlayList.getState();
    syncingList = s.list;
    try {
      // Only an acknowledged full snapshot can be followed by a list-less one.
      await syncNativeQueue({
        ...(s.list !== syncedList && { list: s.list.map(nativeTrack) }),
        playId: s.playId,
        nextId: s.nextId,
        randomOffset:
          s.playMode === PlayMode.Random && s.playId && !s.nextId && s.list.length > 1
            ? shuffleOffset(s.playId, s.list.length)
            : undefined,
        playMode: s.playMode,
        shouldKeepPagesOrderInRandomPlayMode: s.shouldKeepPagesOrderInRandomPlayMode,
      });
      syncedList = syncingList;
      retry = true;
    } catch {
      syncedList = undefined;
      if (retry) queueSyncPending = true;
      else log.warn("原生播放队列同步失败，下次更新时将重新同步");
      retry = false;
    } finally {
      syncingList = undefined;
    }
  }
  queueSyncRunning = false;
}

const updatePlaybackState = () => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  }

  if (window.electron && window.electron.updatePlaybackState) {
    window.electron.updatePlaybackState(!audio.paused);
  }
};

// A URL or retry that was already in flight must not wake the player after the sleep deadline.
let pausedForSleep = false;
export function pauseForSleep() {
  pausedForSleep = true;
  audio.pause();
  if (usePlayList.getState().isPlaying) usePlayList.setState({ isPlaying: false });
}

let playAttempt = 0;
const playAudioSafely = async (allowRepair = true): Promise<void> => {
  if (pausedForSleep) return;
  const src = audio.src;
  const loading = src.startsWith("biu-webdav://audio/");
  if (loading && allowRepair && usePlayList.getState().isWebDavLoading) return;
  const attempt = ++playAttempt;
  if (loading) usePlayList.setState({ isWebDavLoading: true });
  try {
    await audio.play();
  } catch (error) {
    if (pausedForSleep || audio.src !== src || attempt !== playAttempt) return;
    if ((error as DOMException)?.name === "NotSupportedError") {
      const item = usePlayList.getState().getPlayItem();
      if (item?.source === "webdav") {
        const message = (error as DOMException).message ?? "";
        const missing = message.includes("未找到 WebDAV 歌曲");
        if (missing && allowRepair) {
          const lists = await readWebDavLists();
          if (
            pausedForSleep ||
            audio.src !== src ||
            attempt !== playAttempt ||
            usePlayList.getState().playId !== item.id
          )
            return;
          const recovered = lists && syncWebDavQueue(lists, src);
          const url = recovered && playbackUrl(recovered);
          if (recovered && url) {
            const position = audio.currentTime;
            audio.src = url;
            if (position > 0) audio.currentTime = position;
            void updateWebDavPlaybackInfo(recovered);
            return playAudioSafely(false);
          }
        }
        usePlayList.setState({ isPlaying: false });
        if (missing) toastError("这条播放记录已失效，请从远程列表重新选择歌曲");
        else if (message.includes("未找到对应的 WebDAV 列表")) toastError("找不到这首歌所属的 WebDAV 列表");
        else if (message.includes("音频加载超时")) toastError("WebDAV 音频加载超时，请稍后重试");
        else toastError("无法播放 WebDAV 歌曲，请检查远程文件和连接设置");
        return;
      }
      const refreshed = await refreshCurrentAudioSource();
      if (refreshed && !pausedForSleep) {
        try {
          await audio.play();
          return;
        } catch (retryError) {
          handlePlayError(retryError);
          return;
        }
      }
      return;
    }
    handlePlayError(error);
  } finally {
    if (loading && attempt === playAttempt) usePlayList.setState({ isWebDavLoading: false });
  }
};

const getPlaybackPosition = () => (audio.src ? audio.currentTime : usePlayProgress.getState().currentTime);

const updatePositionState = () => {
  if (!("mediaSession" in navigator)) return;
  const duration = audio.src && Number.isFinite(audio.duration) ? audio.duration : usePlayList.getState().duration;
  if (!duration || !Number.isFinite(duration) || duration <= 0) return;
  const position = getPlaybackPosition();
  navigator.mediaSession.setPositionState({
    duration,
    playbackRate: audio.playbackRate,
    position: Number.isFinite(position) ? Math.max(0, Math.min(duration, position)) : 0,
  });
};

type PlayIdentity = Pick<PlayItem, "type" | "sid" | "bvid" | "source" | "id">;

export const isSame = (item1?: PlayIdentity, item2?: PlayIdentity) => {
  if (!item1 || !item2) {
    return false;
  }
  if (!isBilibiliSource(item1.source) || !isBilibiliSource(item2.source)) {
    return item1.source === item2.source && Boolean(item1.id) && item1.id === item2.id;
  }
  if (item1.type !== item2.type) {
    return false;
  }
  if (item1.type === "mv") {
    return Boolean(item1.bvid) && Boolean(item2.bvid) && item1.bvid === item2.bvid;
  }
  if (item1.type === "audio") {
    return item1.sid !== undefined && item2.sid !== undefined && item1.sid === item2.sid;
  }
  return false;
};

const shouldReportPlayRecord = (item?: { type: PlayDataType; source?: PlaySource }) =>
  item?.type === "mv" && isBilibiliSource(item.source);

export function matchesRequestedTrack(
  existing: PlayData | undefined,
  requested: PlayIdentity & Pick<PlayItem, "cid" | "totalPage">,
) {
  const specificPart = requested.type === "mv" && requested.cid && (requested.totalPage ?? 1) > 1;
  return isSame(existing, requested) && (!specificPart || existing?.cid === requested.cid);
}

export const usePlayList = create<State & Action>()(
  persist(
    immer((set, get) => {
      let lastTrackIndex = -1;
      const ensureAudioSrcValid = async () => {
        const { playId, list } = get();
        const currentPlayItem = list.find(item => item.id === playId);
        const url = currentPlayItem && playbackUrl(currentPlayItem);
        if (currentPlayItem && url && (!isBilibiliSource(currentPlayItem.source) || isUrlValid(url))) {
          if (audio.src !== url || audio.error) {
            const currentTime = usePlayProgress.getState().currentTime;
            if (audio.src !== url) audio.src = url;
            else audio.load();
            if (currentTime > 0) audio.currentTime = currentTime;
          }
          return;
        }

        if (currentPlayItem?.type === "mv" && currentPlayItem?.bvid && currentPlayItem?.cid) {
          const mvPlayData = await getDashUrl(currentPlayItem.bvid, currentPlayItem.cid);
          if (get().playId !== playId) return;
          if (mvPlayData?.audioUrl) {
            if (audio.src !== mvPlayData.audioUrl) {
              audio.src = mvPlayData.audioUrl;
              const currentTime = usePlayProgress.getState().currentTime;
              if (typeof currentTime === "number") {
                audio.currentTime = currentTime;
              }
            }
            set(state => {
              const listItem = state.list.find(item => item.id === state.playId);
              if (listItem) {
                listItem.audioUrl = mvPlayData.audioUrl;
                listItem.videoUrl = mvPlayData.videoUrl;
                listItem.isLossless = mvPlayData.isLossless;
                listItem.isDolby = mvPlayData.isDolby;
              }
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "mv",
              bvid: currentPlayItem.bvid,
              cid: currentPlayItem.cid,
              title: currentPlayItem.title,
              mvPlayData,
            });
            toastError("无法获取音频播放链接");
          }
        }

        if (currentPlayItem?.type === "audio" && currentPlayItem?.sid) {
          const musicPlayData = await getAudioUrl(currentPlayItem.sid);
          if (get().playId !== playId) return;
          if (musicPlayData?.audioUrl) {
            if (audio.src !== musicPlayData.audioUrl) {
              audio.src = musicPlayData.audioUrl;
              const currentTime = usePlayProgress.getState().currentTime;
              if (typeof currentTime === "number") {
                audio.currentTime = currentTime;
              }
            }
            set(state => {
              const listItem = state.list.find(item => item.id === state.playId);
              if (listItem) {
                listItem.audioUrl = musicPlayData.audioUrl;
                listItem.isLossless = musicPlayData.isLossless;
              }
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "audio",
              sid: currentPlayItem.sid,
              title: currentPlayItem.title,
              musicPlayData,
            });
            toastError("无法获取音频播放链接");
          }
        }
      };

      return {
        isPlaying: false,
        isWebDavLoading: false,
        isMuted: false,
        volume: 0.5,
        playMode: PlayMode.Loop,
        rate: 1,
        duration: undefined,
        shouldKeepPagesOrderInRandomPlayMode: true,
        list: [],
        init: initializeAudio(async () => {
          if (audio) {
            let hydratedFromBackend = false;
            if (isTauriRuntime() && audio instanceof NativeAudioAdapter) {
              const snap = await audio.hydrateFromBackend();
              if (!snap?.queueReady) syncedList = undefined;
              if (snap && (snap.isPlaying || snap.src || snap.queueReady)) {
                hydratedFromBackend = Boolean(snap.isPlaying || snap.src);
                const selected = snap.playId ? get().list.find(item => item.id === snap.playId) : undefined;
                const nextId = selected && restoredNextId(get(), selected.id, snap.nextId);
                suppressNativeTrackSwitch = true;
                try {
                  set(state => {
                    state.isPlaying = snap.isPlaying;
                    state.volume = snap.volume;
                    state.isMuted = snap.muted;
                    state.rate = snap.rate || 1;
                    if (snap.duration > 0) state.duration = Math.round(snap.duration * 100) / 100;
                    if (selected) {
                      state.playId = selected.id;
                      state.nextId = nextId;
                    }
                    if (typeof snap.playMode === "number" && snap.playMode >= 1 && snap.playMode <= 4) {
                      state.playMode = snap.playMode as PlayMode;
                    }
                  });
                  if (
                    selected &&
                    snap.playMode === PlayMode.Random &&
                    snap.randomOffset &&
                    snap.randomOffset < get().list.length
                  ) {
                    shuffle = { playId: selected.id, length: get().list.length, offset: snap.randomOffset };
                  }
                  if (snap.fileTags) applyFileTags(snap.fileTags);
                  if (hydratedFromBackend)
                    usePlayProgress.getState().setCurrentTime(Math.round((snap.currentTime || 0) * 100) / 100);
                } finally {
                  suppressNativeTrackSwitch = false;
                }
              }
              if (snap && !snap.src && !snap.queueReady) {
                const resume = (await (
                  await import("@tauri-apps/api/core")
                ).invoke("store_get", { name: "playback-resume" })) as
                  | {
                      playId?: string;
                      nextId?: string | null;
                      webDavListId?: string;
                      title?: string;
                      duration?: number;
                      position: number;
                      volume: number;
                      isMuted: boolean;
                      playMode: PlayMode;
                      rate: number;
                    }
                  | undefined;
                if (resume?.playId && resume.webDavListId && !get().list.length) {
                  const { playId: id, webDavListId, duration, title } = resume;
                  set({
                    list: [
                      {
                        source: "webdav",
                        type: "audio",
                        id,
                        webDavListId,
                        title: title || "WebDAV 歌曲",
                        duration,
                        audioUrl: webDavMediaUrl("audio", webDavListId, id),
                      },
                    ],
                  });
                }
                let savedTrack = get().list.find(item => item.id === resume?.playId);
                // The queue can already be repaired while the last native resume record
                // still points at the old ID (e.g. exit before the first play).
                if (!savedTrack && resume?.webDavListId) {
                  const selected = get().getPlayItem();
                  if (
                    selected?.source === "webdav" &&
                    selected.webDavListId === resume.webDavListId &&
                    selected.title === resume.title &&
                    selected.duration &&
                    resume.duration &&
                    Math.abs(selected.duration - resume.duration) <= 0.5
                  )
                    savedTrack = selected;
                }
                if (resume?.playId && savedTrack) {
                  suppressNativeTrackSwitch = true;
                  try {
                    const duration =
                      savedTrack.duration || (get().playId === savedTrack.id ? get().duration : undefined);
                    const position =
                      resume.position >= 0 && (!duration || resume.position < duration) ? resume.position : 0;
                    set({
                      playId: savedTrack.id,
                      nextId: restoredNextId(get(), savedTrack.id, resume.nextId),
                      duration,
                      volume: resume.volume,
                      isMuted: resume.isMuted,
                      playMode: resume.playMode,
                      rate: resume.rate,
                    });
                    usePlayProgress.getState().setCurrentTime(position);
                    localStorage.setItem("play-current-time", String(position));
                  } finally {
                    suppressNativeTrackSwitch = false;
                  }
                }
              }
              if (!nativeTrackEventUnlisten) {
                await import("@tauri-apps/api/event")
                  .then(async ({ listen }) => {
                    function adopt(payload: NativeAudioStateSnapshot) {
                      if (!payload) return;
                      const changed =
                        payload.playId && payload.playId !== get().playId
                          ? get().list.find(i => i.id === payload.playId)
                          : undefined;
                      if (changed && audio instanceof NativeAudioAdapter && !audio.adoptSnapshot(payload)) return;
                      const nextId = changed && restoredNextId(get(), changed.id, payload.nextId);
                      suppressNativeTrackSwitch = true;
                      try {
                        usePlayList.setState(state => {
                          if (changed) {
                            state.playId = changed.id;
                            state.nextId = nextId;
                            state.duration = payload.duration || changed.duration;
                            state.isPlaying = payload.isPlaying;
                          }
                          if (typeof payload.playMode === "number" && payload.playMode >= 1 && payload.playMode <= 4) {
                            state.playMode = payload.playMode as PlayMode;
                          }
                          if (typeof payload.volume === "number") state.volume = payload.volume;
                          if (typeof payload.muted === "boolean") state.isMuted = payload.muted;
                        });
                        if (payload.fileTags) applyFileTags(payload.fileTags);
                        if (changed) usePlayProgress.getState().setCurrentTime(payload.currentTime);
                      } finally {
                        suppressNativeTrackSwitch = false;
                      }
                    }
                    const stopTags = await listen<NativeFileTags>("audio://file-tags", event =>
                      applyFileTags(event.payload),
                    );
                    const stopTrack = await listen<NativeAudioStateSnapshot>("audio://track-changed", event =>
                      adopt(event.payload),
                    );
                    // A suspended WebView can miss both events. Reconcile the native
                    // cursor and its tags without starting the decoder again.
                    const resume = async () => {
                      if (document.hidden || !(audio instanceof NativeAudioAdapter)) return;
                      const previous = get().playId;
                      const attempt = playAttempt;
                      const { invoke } = await import("@tauri-apps/api/core");
                      const snapshot = await invoke<NativeAudioStateSnapshot>("audio_get_state").catch(() => null);
                      if (
                        !snapshot?.src ||
                        !snapshot.playId ||
                        snapshot.isLoading ||
                        previous !== get().playId ||
                        attempt !== playAttempt
                      )
                        return;
                      if (snapshot.playId !== previous) adopt(snapshot);
                      else if (snapshot.fileTags) applyFileTags(snapshot.fileTags);
                    };
                    document.addEventListener("visibilitychange", resume);
                    return () => {
                      stopTags();
                      stopTrack();
                      document.removeEventListener("visibilitychange", resume);
                    };
                  })
                  .then(fn => {
                    nativeTrackEventUnlisten = fn;
                  })
                  .catch(() => log.warn("未能订阅原生播放状态"));
              }
            }

            if (!hydratedFromBackend) {
              const lists = await readWebDavLists();
              if (lists) syncWebDavQueue(lists);
            }

            audio.volume = get().volume;
            audio.muted = get().isMuted;
            audio.defaultPlaybackRate = get().rate;
            audio.playbackRate = get().rate;
            audio.loop = get().playMode === PlayMode.Single;

            audio.ondurationchange = () => {
              const dur = audio.duration;
              if (!Number.isNaN(dur) && dur !== Infinity) {
                set({ duration: Math.round(dur * 100) / 100 });
                updatePositionState();
              }
            };

            let wasBuffering = false;
            audio.ontimeupdate = () => {
              const buffering = audio instanceof NativeAudioAdapter && audio.buffering;
              if (buffering !== wasBuffering) {
                wasBuffering = buffering;
                if ("mediaSession" in navigator) {
                  navigator.mediaSession.playbackState = buffering || audio.paused ? "paused" : "playing";
                  updatePositionState();
                }
              }
              const currentTime = Math.round(audio.currentTime * 100) / 100;
              usePlayProgress.getState().setCurrentTime(currentTime);
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, currentTime, audio.duration, 0);
              }
            };

            audio.onseeked = () => {
              updatePositionState();
            };

            audio.onratechange = () => {
              updatePositionState();
            };

            audio.onerror = () => {
              if (get().getPlayItem()?.source !== "webdav") return;
              set({ isPlaying: false });
              if (
                audio.error?.code === MediaError.MEDIA_ERR_NETWORK ||
                audio.error?.code === MediaError.MEDIA_ERR_DECODE
              ) {
                toastError("WebDAV 音频读取失败");
              }
            };

            audio.onplay = () => {
              set({ isPlaying: true, isWebDavLoading: false });
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 1);
              }
            };

            audio.onpause = () => {
              set({ isPlaying: false });
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 2);
              }
            };

            audio.onended = () => {
              if (pausedForSleep || get().playMode === PlayMode.Single) {
                return;
              }

              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.duration, audio.duration, 4);
                endPlayReport();
              }

              const currentIndex = get().list.findIndex(item => item.id === get().playId);
              if (get().playMode === PlayMode.Sequence && currentIndex === get().list.length - 1) {
                audio.currentTime = 0;
                audio.pause();
                return;
              }

              get().next();
            };

            if ("mediaSession" in navigator) {
              navigator.mediaSession.setActionHandler("play", () => {
                if (audio.paused) void get().togglePlay();
              });
              navigator.mediaSession.setActionHandler("pause", () => {
                if (!audio.paused) audio.pause();
              });
              navigator.mediaSession.setActionHandler("previoustrack", () => get().prev());
              navigator.mediaSession.setActionHandler("nexttrack", () => {
                if (get().list.length > 1) {
                  get().next();
                }
              });
              navigator.mediaSession.setActionHandler("seekto", details => {
                if (details.seekTime != null) get().seek(details.seekTime);
              });
              navigator.mediaSession.setActionHandler("seekbackward", details => {
                get().seek(getPlaybackPosition() - (details.seekOffset ?? 10));
              });
              navigator.mediaSession.setActionHandler("seekforward", details => {
                get().seek(getPlaybackPosition() + (details.seekOffset ?? 10));
              });
            }

            if (get().playId) {
              const playItem = get().list.find(item => item.id === get().playId);
              if (playItem) {
                if (!hydratedFromBackend) {
                  usePlayProgress.getState().initCurrentTime();
                }
                const duration = get().duration || playItem.duration;
                // Restore the controls from saved metadata without opening a media stream.
                if (duration && Number.isFinite(duration) && duration > 0) {
                  if (get().duration !== duration) set({ duration });
                } else {
                  await ensureAudioSrcValid();
                  if (get().playId !== playItem.id) return;
                }

                updateMediaSession({
                  title: playItem.title,
                  artist: playItem.ownerName,
                  cover: playItem.pageCover || playItem.cover,
                });
                if (hydratedFromBackend) {
                  updatePlaybackState();
                }
                updatePositionState();
                if (playItem.source === "webdav") void updateWebDavPlaybackInfo(playItem);
              }
            }
          }
        }),
        toggleMute: () => {
          if (audio) {
            audio.muted = !audio.muted;
          }
          set(s => ({ isMuted: !s.isMuted }));
        },
        setVolume: volume => {
          if (audio) {
            audio.volume = volume;
          }
          set(state => {
            state.volume = volume;
          });
        },
        togglePlayMode: () => {
          const playModeList = getPlayModeList();
          const currentIndex = playModeList.findIndex(item => item.value === get().playMode);
          const nextIndex = (currentIndex + 1) % playModeList.length;
          const nextPlayMode = playModeList[nextIndex].value;

          if (audio) {
            audio.loop = nextPlayMode === PlayMode.Single;
          }
          set(state => {
            state.playMode = nextPlayMode;
          });
        },
        setRate: rate => {
          if (audio) {
            audio.defaultPlaybackRate = rate;
            audio.playbackRate = rate;
          }
          set(state => {
            state.rate = rate;
          });
        },
        seek: s => {
          if (!Number.isFinite(s)) return;
          const duration = audio.src && audio.duration > 0 ? audio.duration : get().duration;
          const position = Math.max(0, duration && duration > 0 ? Math.min(s, duration) : s);
          usePlayProgress.getState().setCurrentTime(position);
          if (audio.src) {
            audio.currentTime = position;
          }
          updatePositionState();
        },
        togglePlay: async () => {
          pausedForSleep = false;
          if (!get().list?.length) {
            return;
          }

          if (!get().playId) {
            set({ playId: get().list[0].id });
            return;
          }

          if (audio.paused) {
            const id = get().playId;
            await ensureAudioSrcValid();
            if (id === get().playId) await playAudioSafely();
          } else {
            audio.pause();
            set(state => {
              state.isPlaying = false;
            });
          }
        },
        setShouldKeepPagesOrderInRandomPlayMode: shouldKeep => {
          set({ shouldKeepPagesOrderInRandomPlayMode: shouldKeep });
        },
        play: async item => {
          pausedForSleep = false;
          const { type, bvid, sid, cover, ownerName, ownerMid, id, source } = item;
          const { list, playId } = get();
          const currentItem = list?.find(item => item.id === playId);
          const title = source === "webdav" ? item.title : sanitizeTitle(item.title);

          // 当前正在播放，如果暂停了则播放
          if (matchesRequestedTrack(currentItem, item)) {
            if (audio.paused) {
              await ensureAudioSrcValid();
              if (get().playId === playId) await playAudioSafely();
            }
            return;
          }

          // 列表已存在
          const existItem = list?.find(existing => matchesRequestedTrack(existing, item));
          if (existItem) {
            set({ playId: existItem.id });
            return;
          }

          const isBilibili = isBilibiliSource(source);
          // 新添加项
          let playItem: PlayData[] = !isBilibili && id ? [{ ...item, id, title }] : [makeBiliQueueItem(item, title)];
          // 补充缺失信息
          if (isBilibili && (!cover || !ownerName || !ownerMid)) {
            if (type === "mv" && bvid && !playItem[0]?.cid) {
              playItem = await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              playItem = await getAudioData(sid);
            }
          }

          const nextPlayItem = playItem[0];
          if (!nextPlayItem) {
            toastError("播放失败：无法获取播放信息");
            return;
          }

          set(state => {
            state.list = [...state.list, ...playItem];
            state.playId = nextPlayItem.id;
          });
        },
        playListItem: async (id: string) => {
          pausedForSleep = false;
          if (get().playId === id) {
            if (audio.paused) await get().togglePlay();
            return;
          }

          set(state => {
            state.playId = id;
            if (state.nextId === id) {
              state.nextId = undefined;
            }
          });
        },
        playList: async (items, playMode) => {
          if (!items.length) return;
          pausedForSleep = false;
          const previousId = get().playId;
          const newList = items.map(item => ({
            ...item,
            title: item.source === "webdav" ? item.title : sanitizeTitle(item.title),
            id: !isBilibiliSource(item.source) && item.id ? item.id : idGenerator(),
          }));

          set(state => {
            state.list = newList;
            state.playId = newList[0].id;
            state.nextId = undefined;
            if (playMode !== undefined) state.playMode = playMode;
          });
          if (playMode !== undefined) audio.loop = playMode === PlayMode.Single;
          if (previousId === newList[0].id && audio.paused) {
            await ensureAudioSrcValid();
            await playAudioSafely();
          }
        },
        next: async () => {
          pausedForSleep = false;
          const { playMode, list, playId, nextId, shouldKeepPagesOrderInRandomPlayMode } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          if (nextId) {
            set(state => {
              state.playId = nextId;
              state.nextId = undefined;
            });
            return;
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          if (currentIndex === -1) return;
          const nextIndex = (currentIndex + 1) % list.length;
          switch (playMode) {
            case PlayMode.Sequence:
            case PlayMode.Single:
            case PlayMode.Loop: {
              if (list.length === 1) {
                audio.currentTime = 0;
                await playAudioSafely();
                break;
              }

              set(state => {
                state.playId = list[nextIndex].id;
              });
              break;
            }
            case PlayMode.Random: {
              const currentPlayItem = list[currentIndex];

              if (list.length === 1) {
                audio.currentTime = 0;
                await playAudioSafely();
                break;
              }

              // 保持分集顺序，且当前为分集视频，且不是最后一集
              if (
                shouldKeepPagesOrderInRandomPlayMode &&
                currentPlayItem.pageIndex &&
                currentPlayItem.pageIndex !== currentPlayItem.totalPage
              ) {
                const nextPage = list.find(
                  item => item.bvid === currentPlayItem.bvid && item.pageIndex === currentPlayItem.pageIndex! + 1,
                );
                if (nextPage) {
                  set({ playId: nextPage.id });
                  break;
                }
              }

              // Uniform among the other tracks without allocating a shuffled copy of a large queue.
              const offset = shuffleOffset(playId, list.length);
              set({ playId: list[(currentIndex + offset) % list.length].id });
              break;
            }
          }
        },
        prev: async () => {
          pausedForSleep = false;
          const { playId, list } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          if (currentIndex === -1) return;

          const prevIndex = (currentIndex - 1 + list.length) % list.length;

          set(state => {
            state.playId = list[prevIndex].id;
          });
        },
        addToNext: async item => {
          const { type, bvid, sid, cover, ownerName, ownerMid, id, source } = item;
          const { playId, nextId: currentNextId, list } = get();
          const currentItem = list.find(item => item.id === playId);
          const title = source === "webdav" ? item.title : sanitizeTitle(item.title);
          // 如果当前正在播放，则不添加
          if (matchesRequestedTrack(currentItem, item)) {
            return;
          }

          // 如果下一首就是要添加的，则不添加
          if (currentNextId) {
            const currentNextItem = list.find(item => item.id === currentNextId);
            if (matchesRequestedTrack(currentNextItem, item)) {
              return;
            }
          }

          // 列表已存在
          const existItemIndex = list.findIndex(existing => matchesRequestedTrack(existing, item));
          if (existItemIndex !== -1) {
            set(state => {
              state.nextId = list[existItemIndex].id;
              // 将已存在项移动到下一首
              const [existing] = state.list.splice(existItemIndex, 1);
              const currentItemIndex = state.list.findIndex(item => item.id === playId);
              state.list.splice(currentItemIndex + 1, 0, existing);
            });
            return;
          }

          let nextPlayItem: PlayData[] =
            !isBilibiliSource(source) && id
              ? [
                  {
                    ...item,
                    id,
                    title,
                    cover: formatUrlProtocol(cover),
                  },
                ]
              : [makeBiliQueueItem(item, title)];
          if (isBilibiliSource(source) && (!cover || !ownerName || !ownerMid)) {
            if (type === "mv" && bvid && !nextPlayItem[0]?.cid) {
              nextPlayItem = await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              nextPlayItem = await getAudioData(sid);
            }
          }

          if (!nextPlayItem || nextPlayItem.length === 0) {
            toastError("添加失败：无法获取播放信息");
            return;
          }

          const nextId = nextPlayItem[0].id;
          // 空列表，直接播放
          if (list.length === 0) {
            set({
              playId: nextId,
              list: nextPlayItem,
            });
            return;
          }

          // 当前播放的是音频，则直接插入到其后面
          if (currentItem?.type === "audio") {
            set(state => {
              state.nextId = nextId;
              const currentItemIndex = list.findIndex(item => item.id === state.playId);
              state.list.splice(currentItemIndex + 1, 0, ...nextPlayItem);
            });
          }

          // 当前播放的是视频，找到最后一个分集的索引，插入到其后面
          if (currentItem?.type === "mv") {
            const currentMVLastPageIndex = list.findLastIndex(item =>
              isSame(item, { type: "mv", bvid: currentItem.bvid }),
            );
            set(state => {
              state.nextId = nextId;
              state.list.splice(currentMVLastPageIndex + 1, 0, ...nextPlayItem);
            });
          }
        },
        addList: async (items, keyOf) => {
          const { list } = get();
          // A playlist can contain individual video parts; other callers keep whole-video identity.
          const keys = keyOf && new Set(list.map(keyOf));
          const missing =
            list.length || keyOf
              ? items.filter(item => {
                  const key = keyOf?.(item);
                  if (key !== undefined && keys) {
                    if (keys.has(key)) return false;
                    keys.add(key);
                    return true;
                  }
                  return !list.some(existing => isSame(existing, item));
                })
              : items;
          if (!missing.length) return;
          // Legacy sources start the first empty queue. Named-playlist enqueue is distinct from Play.
          if (!list.length && !keyOf) {
            get().playList(missing);
            return;
          }
          const paddingItems = missing.map(item => ({
            ...item,
            title: item.source === "webdav" ? item.title : sanitizeTitle(item.title),
            id: !isBilibiliSource(item.source) && item.id ? item.id : idGenerator(),
          }));
          set({ list: [...list, ...paddingItems] });
        },
        delPage: async id => {
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          if (id === get().playId) {
            try {
              await get().next();
            } catch (error) {
              handlePlayError(error);
            }
          }

          set(state => {
            const removeIndex = state.list.findIndex(item => item.id === id);
            if (removeIndex !== -1) {
              state.list.splice(removeIndex, 1);
            }
          });
        },
        del: async id => {
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          const { playId, list } = get();
          const playItem = list.find(item => item.id === playId);
          const removedItem = list.find(item => item.id === id);

          if (isSame(playItem, removedItem)) {
            if (removedItem?.type === "audio") {
              try {
                await get().next();
              } catch (error) {
                handlePlayError(error);
              }
            } else {
              if (list.some(item => !isSame(item, removedItem))) {
                const lastIndex = list.findLastIndex(item => isSame(item, removedItem));
                if (lastIndex !== -1) {
                  const nextPlayIndex = (lastIndex + 1) % list.length;
                  set(state => {
                    state.playId = state.list[nextPlayIndex].id;
                  });
                }
              } else {
                get().clear();
                return;
              }
            }
          }

          set(state => {
            remove(state.list, item => isSame(item, removedItem));
          });
        },
        removeWebDavItems: ids => {
          const { list, playId, nextId } = get();
          const removed = new Set(ids);
          const keep = (item: PlayData) => item.source !== "webdav" || !removed.has(item.id);
          const remaining = list.filter(keep);
          if (remaining.length === list.length) return;
          if (!remaining.length) {
            get().clear();
            return;
          }
          const index = list.findIndex(item => item.id === playId);
          const selected = list[index];
          const next = selected && !keep(selected) ? (list.slice(index + 1).find(keep) ?? remaining[0]).id : playId;
          set({
            list: remaining,
            playId: next,
            nextId: remaining.some(item => item.id === nextId) ? nextId : undefined,
          });
        },
        clear: () => {
          const currentPlayItem = get().getPlayItem?.();
          if (shouldReportPlayRecord(currentPlayItem)) {
            endPlayReport();
          }
          if (audio.src) {
            audio.removeAttribute("src");
            audio.load();
          }
          if ("mediaSession" in navigator) {
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.setPositionState();
          }
          set(state => {
            state.isPlaying = false;
            state.duration = undefined;
            state.list = [];
            state.playId = undefined;
            state.nextId = undefined;
          });
          usePlayProgress.getState().setCurrentTime(0);
        },
        getPlayItem: () => {
          const { playId, list } = get();
          if (!playId) return;
          if (list[lastTrackIndex]?.id !== playId) lastTrackIndex = list.findIndex(item => item.id === playId);
          return list[lastTrackIndex];
        },
        getAudio: () => audio,
      };
    }),
    {
      name: "play-list-store",
      storage: createPlayListStorage(),
      partialize: state => ({
        isMuted: state.isMuted,
        volume: state.volume,
        playMode: state.playMode,
        rate: state.rate,
        duration: state.duration,
        list: state.list,
        playId: state.playId,
        nextId: state.nextId,
        shouldKeepPagesOrderInRandomPlayMode: state.shouldKeepPagesOrderInRandomPlayMode,
      }),
    },
  ),
);

let applyingFileTags = false;
function applyFileTags(tags: NativeFileTags) {
  const state = usePlayList.getState();
  if (state.playId !== tags.id) return;
  const index = state.list.findIndex(item => item.id === tags.id);
  const item = state.list[index];
  if (
    !item ||
    (tags.webDavListId ? item.source !== "webdav" || item.webDavListId !== tags.webDavListId : item.source !== "local")
  )
    return;
  applyingFileTags = true;
  try {
    usePlayList.setState(draft => {
      const current = draft.list[index];
      if (tags.title) current.title = tags.title;
      if (tags.artist) current.ownerName = tags.artist;
      if (tags.album) current.album = tags.album;
      if (tags.duration && tags.duration > 0) current.duration = tags.duration;
      if (current.cover !== (tags.cover ?? undefined)) current.cover = tags.cover ?? undefined;
      if (tags.lossless != null) current.isLossless = tags.lossless;
    });
  } finally {
    applyingFileTags = false;
  }
}

async function updateWebDavPlaybackInfo(item: PlayData) {
  // Native playback reads the same file header as mpv, even with the app in the background.
  if (isTauriRuntime() || !item.webDavListId) return;
  try {
    const metadata = await window.electron.getWebDavTrackMetadata(item.webDavListId, item.id);
    const cover = metadata.hasCover ? webDavMediaUrl("cover", item.webDavListId, item.id) : undefined;
    // Search outside Immer so looking up one song does not draft every preceding row.
    const index = usePlayList.getState().list.findIndex(track => track.id === item.id);
    if (index === -1) return;
    usePlayList.setState(state => {
      const queued = state.list[index];
      queued.title = metadata.title;
      // JSON omits undefined values. Re-adding those keys would replace the entire
      // hydrated list on the first playback of every track with missing tags.
      if (queued.ownerName !== metadata.artist) queued.ownerName = metadata.artist;
      if (queued.cover !== cover) queued.cover = cover;
      if (queued.isLossless !== metadata.lossless) queued.isLossless = metadata.lossless;
      if (metadata.duration && metadata.duration > 0) {
        queued.duration = metadata.duration;
        if (state.playId === item.id && !(audio.duration > 0)) state.duration = metadata.duration;
      }
    });
    if (usePlayList.getState().playId === item.id) {
      updateMediaSession({ title: metadata.title, artist: metadata.artist, cover });
    }
  } catch {
    // Playback can continue with the filename when tags are unavailable.
  }
}

async function refreshCurrentAudioSource(): Promise<boolean> {
  const { getPlayItem } = usePlayList.getState?.() ?? {};
  const playItem = getPlayItem?.();

  if (!playItem) {
    return false;
  }

  try {
    if (playItem.type === "mv" && playItem.bvid && playItem.cid) {
      const mvPlayData = await getDashUrl(playItem.bvid, playItem.cid);
      if (usePlayList.getState().playId !== playItem.id) return false;
      if (mvPlayData?.audioUrl) {
        audio.src = mvPlayData.audioUrl;
        usePlayList.setState(state => {
          const listItem = state.list.find(item => item.id === state.playId);
          if (listItem) {
            listItem.audioUrl = mvPlayData.audioUrl;
            listItem.videoUrl = mvPlayData.videoUrl;
            listItem.isLossless = mvPlayData.isLossless;
            listItem.isDolby = mvPlayData.isDolby;
          }
        });
        return true;
      }
    }

    if (playItem.type === "audio" && playItem.sid) {
      const musicPlayData = await getAudioUrl(playItem.sid);
      if (usePlayList.getState().playId !== playItem.id) return false;
      if (musicPlayData?.audioUrl) {
        audio.src = musicPlayData.audioUrl;
        usePlayList.setState(state => {
          const listItem = state.list.find(item => item.id === state.playId);
          if (listItem) {
            listItem.audioUrl = musicPlayData.audioUrl;
            listItem.isLossless = musicPlayData.isLossless;
          }
        });
        return true;
      }
    }
  } catch (refreshError) {
    log.error("刷新播放链接失败", {
      playItem,
      refreshError,
    });
    handlePlayError(refreshError);
  }

  return false;
}

function resetAudioAndPlay(url: string) {
  audio.src = url;
  audio.currentTime = 0;
  audio.load();
  void playAudioSafely();
}

// 切换歌曲时，更新当前播放的歌曲信息
usePlayList.subscribe(async (state, prevState) => {
  if (applyingFileTags) {
    // Metadata originated in the player. Preserve any in-flight list acknowledgement.
    if (syncingList === prevState.list) syncingList = state.list;
    if (syncedList === prevState.list) syncedList = state.list;
    return;
  }
  if (state.playId !== prevState.playId || state.playMode !== prevState.playMode) shuffle = undefined;
  if (
    state.list !== prevState.list ||
    state.playId !== prevState.playId ||
    state.nextId !== prevState.nextId ||
    state.playMode !== prevState.playMode ||
    state.shouldKeepPagesOrderInRandomPlayMode !== prevState.shouldKeepPagesOrderInRandomPlayMode
  ) {
    scheduleNativeQueueSync();
  }

  if (state.playId !== prevState.playId) {
    if (state.isWebDavLoading) {
      playAttempt++;
      usePlayList.setState({ isWebDavLoading: false });
    }
    if (suppressNativeTrackSwitch) return;
    if (!state.playId) {
      const prevPlayItem = prevState.list.find(item => item.id === prevState.playId);
      if (shouldReportPlayRecord(prevPlayItem)) {
        endPlayReport();
      }
    }

    if (audio && !audio.paused) {
      audio.pause();
    }
    // 切换歌曲
    if (state.playId) {
      const playItem = state.list.find(item => item.id === state.playId);
      usePlayProgress.getState().setCurrentTime(0);
      usePlayList.setState({ duration: playItem?.duration });
      if (playItem) {
        updateMediaSession({
          title: playItem.pageTitle || playItem.title,
          artist: playItem.ownerName,
          cover: playItem.pageCover || playItem.cover,
        });
        if (shouldReportPlayRecord(playItem)) {
          void beginPlayReport(playItem);
        }
      }
      if (playItem?.source === "webdav") {
        const url = playbackUrl(playItem);
        if (!url) {
          toastError("未找到 WebDAV 歌曲所属的远程列表");
          return;
        }
        resetAudioAndPlay(url);
        void updateWebDavPlaybackInfo(playItem);
        return;
      }
      if (playItem?.source === "local" && playItem.audioUrl && audio.paused) {
        resetAudioAndPlay(playItem.audioUrl);
        return;
      }
      if (isUrlValid(playItem?.audioUrl) && audio.paused) {
        resetAudioAndPlay(playItem.audioUrl);
        return;
      }

      if (playItem?.type === "mv") {
        if (playItem?.bvid && playItem?.cid) {
          const mvPlayData = await getDashUrl(playItem.bvid, playItem.cid);
          if (usePlayList.getState().playId !== state.playId) return;
          if (mvPlayData?.audioUrl) {
            usePlayList.setState(state => {
              const listItem = state.list.find(item => item.id === state.playId);
              if (listItem) {
                if (mvPlayData.duration && mvPlayData.duration > 0) {
                  listItem.duration = mvPlayData.duration;
                  state.duration = mvPlayData.duration;
                }
                listItem.audioUrl = mvPlayData?.audioUrl;
                listItem.videoUrl = mvPlayData?.videoUrl;
                listItem.isLossless = mvPlayData?.isLossless;
                listItem.isDolby = mvPlayData?.isDolby;
              }
            });
            resetAudioAndPlay(mvPlayData.audioUrl);
            updateMediaSession({
              title: playItem.pageTitle || playItem.title,
              artist: playItem.ownerName,
              cover: playItem.pageCover || playItem.cover,
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "mv",
              bvid: playItem.bvid,
              cid: playItem.cid,
              title: playItem.title,
              mvPlayData,
            });
            toastError("无法获取音频播放链接");
          }
        } else if (playItem?.bvid) {
          const mvData = await getMVData(playItem.bvid);
          if (usePlayList.getState().playId !== state.playId) return;
          const [firstMV, ...restMV] = mvData;
          if (firstMV?.cid) {
            usePlayList.setState(state => {
              const index = state.list.findIndex(item => item.id === state.playId);
              state.list.splice(index, 1, firstMV, ...restMV);
              state.playId = firstMV.id;
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "mv",
              bvid: playItem.bvid,
              title: playItem.title,
              mvData,
            });
            toastError("无法获取音频播放链接");
          }
        }
      }

      if (playItem?.type === "audio" && playItem?.sid) {
        const musicPlayData = await getAudioUrl(playItem.sid);
        if (usePlayList.getState().playId !== state.playId) return;
        if (musicPlayData?.audioUrl) {
          resetAudioAndPlay(musicPlayData?.audioUrl);

          updateMediaSession({
            title: playItem.title,
            artist: playItem.ownerName,
            cover: playItem.pageCover,
          });

          usePlayList.setState(state => {
            const listItem = state.list.find(item => item.id === state.playId);
            if (listItem) {
              listItem.audioUrl = musicPlayData?.audioUrl;
            }
          });
        } else {
          log.error("无法获取音频播放链接", {
            type: "audio",
            sid: playItem.sid,
            title: playItem.title,
            musicPlayData,
          });
          toastError("无法获取音频播放链接");
        }
      }
    }
  }
});
