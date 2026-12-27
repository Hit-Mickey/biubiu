import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { isTauriRuntime } from "./env";

export interface NativeFileTags {
  id: string;
  webDavListId?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  cover?: string | null;
  lossless?: boolean | null;
}

export interface NativeAudioStateSnapshot {
  timeline: number;
  src: string;
  isPlaying: boolean;
  isLoading?: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  rate: number;
  looping: boolean;
  playId?: string;
  nextId?: string | null;
  queueReady?: boolean;
  randomOffset?: number;
  title?: string;
  artist?: string;
  cover?: string;
  fileTags?: NativeFileTags;
  playMode?: number;
  isSingle?: boolean;
}

export interface NativeTrackMetadata {
  playId?: string;
  title?: string;
  artist?: string;
  cover?: string;
  duration?: number;
}

export interface NativeQueueTrack {
  id: string;
  title: string;
  type: "mv" | "audio";
  source?: "local" | "online" | "webdav";
  bvid?: string;
  aid?: string;
  cid?: string;
  sid?: number;
  audioUrl?: string;
  cover?: string;
  ownerName?: string;
  pageTitle?: string;
  pageCover?: string;
  pageIndex?: number;
  totalPage?: number;
  duration?: number;
  webDavListId?: string;
}

export interface NativeQueueSnapshot {
  /** Omitted for playback changes. An explicit empty array clears the queue. */
  list?: NativeQueueTrack[];
  playId?: string;
  nextId?: string;
  randomOffset?: number;
  playMode: number;
  shouldKeepPagesOrderInRandomPlayMode: boolean;
}

type AudioEventName =
  | "durationchange"
  | "timeupdate"
  | "seeked"
  | "ratechange"
  | "onerror"
  | "error"
  | "play"
  | "playing"
  | "pause"
  | "ended";

/**
 * HTMLAudioElement-compatible proxy backed by libmpv via Rust.
 * Keeps smooth 60fps interpolated `currentTime` locally between 200ms Rust progress ticks.
 */
export class NativeAudioAdapter {
  preload = "metadata";
  controls = false;
  crossOrigin: string | null = "anonymous";

  ondurationchange: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onseeked: (() => void) | null = null;
  onratechange: (() => void) | null = null;
  onerror: ((err?: unknown) => void) | null = null;
  onplay: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onended: (() => void) | null = null;

  private _src = "";
  private _backendSrc = "";
  private _paused = true;
  private _buffering = false;
  private _seeking = false;
  private _volume = 0.5;
  private _muted = false;
  private _rate = 1;
  private _defaultRate = 1;
  private _loop = false;
  private _duration = Number.NaN;
  private _baseTime = 0;
  private _basePerfMs = 0;
  private _error: { code: number; message: string } | null = null;
  private _listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  private _unlisteners: UnlistenFn[] = [];
  private _hydrated = false;
  private _pendingSeek: number | null = null;
  private _loadSeq = 0;
  private _playSeq = 0;
  private _seekSeq = 0;
  private _timeline = 0;

  constructor() {
    if (isTauriRuntime()) {
      void this.attachEvents();
    }
  }

  private async attachEvents() {
    const unState = await listen<NativeAudioStateSnapshot>("audio://state", event => {
      const snap = event.payload;
      if (!snap?.src || snap.isLoading || snap.src !== this._src || snap.timeline < this._timeline) return;
      const timelineChanged = this._timeline !== snap.timeline;
      const externalSeek =
        timelineChanged && this._backendSrc === snap.src && !this._seeking && this._pendingSeek === null;
      if (timelineChanged || !snap.isPlaying) this._buffering = false;
      this._timeline = snap.timeline;
      this._backendSrc = snap.src;

      const prevPaused = this._paused;
      const prevDuration = this._duration;

      if (!this._seeking && this._pendingSeek === null) {
        this._baseTime = Number.isFinite(snap.currentTime) ? snap.currentTime : 0;
        this._basePerfMs = performance.now();
      }

      if (Number.isFinite(snap.duration) && snap.duration > 0) {
        this._duration = snap.duration;
        if (this._duration !== prevDuration) {
          this.emit("durationchange");
        }
      }

      this._volume = snap.volume;
      this._muted = snap.muted;
      this._rate = snap.rate;
      this._loop = snap.looping;

      const nextPaused = !snap.isPlaying;
      this._paused = nextPaused;
      if (prevPaused !== nextPaused) {
        if (nextPaused) {
          this.emit("pause");
        } else {
          this.emit("play");
          this.emit("playing");
        }
      }

      // OS seeks do not run the currentTime setter. Publish their position
      // even when the session stays paused and there are no progress ticks.
      if (externalSeek) this.emit("seeked");
      this.emit("timeupdate");
    });

    const unProgress = await listen<{ currentTime: number; duration: number; timeline: number; buffering?: boolean }>(
      "audio://progress",
      event => {
        if (
          this._paused ||
          this._seeking ||
          !this._src ||
          this._backendSrc !== this._src ||
          event.payload.timeline !== this._timeline
        )
          return;
        const { currentTime, duration } = event.payload;
        this._buffering = event.payload.buffering === true;
        if (Number.isFinite(currentTime)) {
          this._baseTime = currentTime;
          this._basePerfMs = performance.now();
        }
        if (Number.isFinite(duration) && duration > 0 && duration !== this._duration) {
          this._duration = duration;
          this.emit("durationchange");
        }
        this.emit("timeupdate");
      },
    );

    const unEnded = await listen<{ looped?: boolean; timeline: number }>("audio://ended", event => {
      if (!this._src || this._backendSrc !== this._src || event.payload.timeline !== this._timeline) return;
      if (event.payload?.looped) {
        this._baseTime = 0;
        this._basePerfMs = performance.now();
        this.emit("timeupdate");
        return;
      }
      this._paused = true;
      this.emit("ended");
    });

    const unError = await listen<{ code?: number; message?: string; timeline: number }>("audio://error", event => {
      if (!this._src || this._backendSrc !== this._src || event.payload.timeline !== this._timeline) return;
      this._error = {
        code: event.payload?.code ?? 2,
        message: event.payload?.message ?? "Audio playback failed",
      };
      this._paused = true;
      this.emit("error");
    });

    this._unlisteners.push(unState, unProgress, unEnded, unError);
  }

  async hydrateFromBackend(): Promise<NativeAudioStateSnapshot | null> {
    if (!isTauriRuntime()) return null;
    try {
      const snap = await invoke<NativeAudioStateSnapshot>("audio_get_state");
      if (!this.adoptSnapshot(snap)) return null;
      this._hydrated = true;
      return snap;
    } catch {
      return null;
    }
  }

  /** Adopt a track started by native background playback without restarting it. */
  adoptSnapshot(snap: NativeAudioStateSnapshot) {
    if (snap.timeline < this._timeline) return false;
    this._loadSeq++;
    this._playSeq++;
    this._seekSeq++;
    this._timeline = snap.timeline;
    this._src = this._backendSrc = snap.src;
    this._buffering = false;
    this._error = null;
    this._pendingSeek = null;
    this._seeking = false;
    this._paused = !snap.isPlaying;
    this._baseTime = snap.currentTime || 0;
    this._basePerfMs = performance.now();
    this._duration = snap.duration > 0 ? snap.duration : Number.NaN;
    this._volume = snap.volume;
    this._muted = snap.muted;
    this._rate = snap.rate || 1;
    this._loop = snap.looping;
    return true;
  }

  get isHydrated() {
    return this._hydrated;
  }

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    const next = value || "";
    if (next === this._src && next !== "") return;
    this._src = next;
    this._buffering = false;
    this._backendSrc = "";
    this._paused = true;
    this._baseTime = 0;
    this._seeking = false;
    this._pendingSeek = null;
    this._seekSeq++;
    this._duration = Number.NaN;
    this._error = null;
    this._loadSeq += 1;
    this._playSeq += 1;
    if (!next) {
      this._paused = true;
      this._baseTime = 0;
      void invoke("audio_stop").catch(() => undefined);
    }
  }

  get paused(): boolean {
    return this._paused;
  }

  get buffering(): boolean {
    return this._buffering && !this._paused;
  }

  get seeking(): boolean {
    return this._seeking;
  }

  get error(): MediaError | null {
    return this._error as unknown as MediaError | null;
  }

  get duration(): number {
    return this._duration;
  }

  get currentTime(): number {
    if (this._paused || this._buffering || this._seeking || !this._src) {
      return this._baseTime;
    }
    const elapsedSec = Math.min(0.2, Math.max(0, (performance.now() - this._basePerfMs) / 1000)) * this._rate;
    const estimated = this._baseTime + elapsedSec;
    if (Number.isFinite(this._duration) && this._duration > 0) {
      return Math.min(this._duration, estimated);
    }
    return estimated;
  }

  set currentTime(value: number) {
    this._buffering = false;
    const sec = Number.isFinite(value) ? Math.max(0, value) : 0;
    this._baseTime = sec;
    this._basePerfMs = performance.now();
    this._pendingSeek = sec;
    if (!this._src || this._src !== this._backendSrc) return;
    const seekSeq = ++this._seekSeq;
    this._seeking = true;
    void invoke("audio_seek", { positionSecs: sec, src: this._src })
      .then(() => {
        if (seekSeq !== this._seekSeq) return;
        this._seeking = false;
        this._pendingSeek = null;
        this._basePerfMs = performance.now();
        this.emit("seeked");
        this.emit("timeupdate");
      })
      .catch(() => {
        if (seekSeq === this._seekSeq) {
          this._seeking = false;
          this._pendingSeek = null;
        }
      });
  }

  get volume(): number {
    return this._volume;
  }

  set volume(value: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
    this._volume = clamped;
    void invoke("audio_set_volume", { volume: clamped }).catch(() => undefined);
  }

  get muted(): boolean {
    return this._muted;
  }

  set muted(value: boolean) {
    this._muted = Boolean(value);
    void invoke("audio_set_muted", { muted: this._muted }).catch(() => undefined);
  }

  get defaultPlaybackRate(): number {
    return this._defaultRate;
  }

  set defaultPlaybackRate(value: number) {
    this._defaultRate = value;
  }

  get playbackRate(): number {
    return this._rate;
  }

  set playbackRate(value: number) {
    const clamped = Math.max(0.5, Math.min(2.0, Number.isFinite(value) ? value : 1));
    this._baseTime = this.currentTime;
    this._basePerfMs = performance.now();
    this._rate = clamped;
    void invoke("audio_set_rate", { rate: clamped })
      .then(() => this.emit("ratechange"))
      .catch(() => undefined);
  }

  get loop(): boolean {
    return this._loop;
  }

  set loop(value: boolean) {
    this._loop = Boolean(value);
    void invoke("audio_set_loop", { looping: this._loop }).catch(() => undefined);
  }

  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }

  load() {
    this._error = null;
    if (!this._src) {
      this._baseTime = 0;
      this._duration = Number.NaN;
      this._paused = true;
    }
  }

  async play(): Promise<void> {
    if (!this._src) {
      throw new DOMException("No audio source", "NotSupportedError");
    }
    const loadSeq = this._loadSeq;
    const playSeq = ++this._playSeq;
    const seekSeq = this._seekSeq;
    const seekSec = this._pendingSeek ?? (this._baseTime > 0 ? this._baseTime : 0);
    this._pendingSeek = null;
    try {
      const snap = await invoke<NativeAudioStateSnapshot>("audio_play", {
        src: this._src,
        startSecs: seekSec,
        volume: this._volume,
        muted: this._muted,
        rate: this._rate,
        looping: this._loop,
      });
      if (loadSeq !== this._loadSeq || playSeq !== this._playSeq || snap.timeline < this._timeline) return;
      this._timeline = snap.timeline;
      this._error = null;
      this._buffering = false;
      this._backendSrc = snap.src;
      const started = this._paused && snap.isPlaying;
      this._paused = !snap.isPlaying;
      if (seekSeq === this._seekSeq && this._pendingSeek === null) {
        this._baseTime = snap.currentTime;
        this._basePerfMs = performance.now();
      } else if (!this._seeking && this._pendingSeek !== null) {
        this.currentTime = this._pendingSeek;
      }
      if (Number.isFinite(snap.duration) && snap.duration > 0) {
        this._duration = snap.duration;
        this.emit("durationchange");
      }
      if (started) {
        this.emit("play");
        this.emit("playing");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (loadSeq !== this._loadSeq || playSeq !== this._playSeq || msg.includes("play interrupted")) {
        throw new DOMException(msg, "AbortError");
      }
      this._error = { code: 4, message: msg };
      this._paused = true;
      this.emit("error");
      throw new DOMException(msg, "NotSupportedError");
    }
  }

  pause() {
    this._playSeq += 1;
    this._baseTime = this.currentTime;
    this._basePerfMs = performance.now();
    this._paused = true;
    void invoke("audio_pause").catch(() => undefined);
    this.emit("pause");
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
    if (!listener) return;
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
    if (!listener) return;
    this._listeners.get(type)?.delete(listener);
  }

  private emit(name: AudioEventName) {
    switch (name) {
      case "durationchange":
        this.ondurationchange?.();
        break;
      case "timeupdate":
        this.ontimeupdate?.();
        break;
      case "seeked":
        this.onseeked?.();
        break;
      case "ratechange":
        this.onratechange?.();
        break;
      case "error":
      case "onerror":
        this.onerror?.(this._error);
        break;
      case "play":
        this.onplay?.();
        break;
      case "pause":
        this.onpause?.();
        break;
      case "ended":
        this.onended?.();
        break;
      default:
        break;
    }

    const listeners = this._listeners.get(name);
    if (!listeners?.size) return;
    const ev = new Event(name);
    for (const listener of listeners) {
      if (typeof listener === "function") listener(ev);
      else listener.handleEvent(ev);
    }
  }
}

export function syncNativeMetadata(meta: NativeTrackMetadata) {
  if (!isTauriRuntime()) return;
  void invoke("audio_set_metadata", { meta }).catch(() => undefined);
}

export function syncNativeQueue(snapshot: NativeQueueSnapshot) {
  if (!isTauriRuntime()) return;
  return invoke<void>("audio_sync_queue", { snapshot });
}
