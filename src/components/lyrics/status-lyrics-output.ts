import { createElement, useEffect, useRef } from "react";

import { addToast, Button, closeToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { isTauriRuntime } from "@/bridge/env";
import { useStatusLyrics } from "@/store/status-lyrics";

import type { TrackLyrics } from "./use-track-lyrics";

import { statusLyricsSheet } from "./status-lyrics-sheet";

type Update =
  | { kind: "style" | "preferences"; style: ReturnType<typeof useStatusLyrics.getState>["style"]; inPlayer: boolean }
  | { kind: "track"; id?: string; rows: ReturnType<typeof statusLyricsSheet> }
  | { kind: "offset"; offset: number; id?: string }
  | { kind: "disable" };

// Serialize IPC so a slow track change cannot overwrite a newer song. Coalesce slider events.
const pending = new Map<Update["kind"], Update>();
let sending = false;
let retryTimer: number | undefined;

function send(update: Update) {
  if (update.kind === "disable") pending.clear();
  pending.set(update.kind, update);
  void flush();
}

async function flush(attempt = 0) {
  if (sending) return;
  window.clearTimeout(retryTimer);
  sending = true;
  try {
    while (pending.size) {
      const [kind, payload] = pending.entries().next().value!;
      try {
        await invoke("android_status_lyrics", { payload });
      } catch {
        if (pending.get(kind) !== payload) continue;
        // The WebView bridge may be unavailable during an activity transition.
        // Keep only the latest state for the next foreground event after these retries.
        if (attempt < 3) retryTimer = window.setTimeout(() => void flush(attempt + 1), 250 * 2 ** attempt);
        return;
      }
      if (pending.get(kind) === payload) pending.delete(kind);
      attempt = 0;
    }
  } finally {
    sending = false;
  }
}

// The media card can turn lyrics on while the output component is unmounted.
export function useStatusLyricsControls(android: boolean, inPlayer: boolean) {
  const enabled = useStatusLyrics(s => android && s.enabled);
  useEffect(() => {
    if (!android || !isTauriRuntime()) return;
    // Android can suppress background toasts. Offer the permission action when
    // the user returns, without opening Settings over another app or the lock screen.
    const offerOnReturn = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", offerOnReturn);
      const { enabled, requesting, toggle } = useStatusLyrics.getState();
      if (enabled || requesting) return;
      const key = addToast({
        title: "歌词需要悬浮窗权限",
        color: "warning",
        timeout: 10000,
        endContent: createElement(Button, {
          color: "primary",
          size: "sm",
          children: "去授权",
          onPress: () => {
            if (key) closeToast(key);
            void toggle(true);
          },
        }),
      });
    };
    const listener = listen<boolean | null>("android://status-lyrics", ({ payload }) => {
      document.removeEventListener("visibilitychange", offerOnReturn);
      if (payload !== null) useStatusLyrics.setState({ enabled: payload });
      else if (document.hidden) document.addEventListener("visibilitychange", offerOnReturn);
      else offerOnReturn();
    });
    return () => {
      document.removeEventListener("visibilitychange", offerOnReturn);
      void listener.then(unlisten => unlisten());
    };
  }, [android]);

  useEffect(() => {
    if (!android || enabled || !isTauriRuntime()) return;
    // Seed the saved style for a background enable without loading any lyrics.
    send({ kind: "preferences", style: useStatusLyrics.getState().style, inPlayer });
  }, [android, enabled, inPlayer]);
  return enabled;
}

export default function StatusLyricsOutput({
  lyrics: { getSheet, isLoading, hasCache, offset },
  id,
  inPlayer,
  nativeTrack = false,
}: {
  lyrics: TrackLyrics;
  id?: string;
  inPlayer: boolean;
  nativeTrack?: boolean;
}) {
  const style = useStatusLyrics(state => state.style);
  const offsetTrack = nativeTrack && hasCache ? id : undefined;
  const lastTrack = useRef<string | undefined>(undefined);
  useEffect(() => {
    let generation = 0;
    const check = async () => {
      const current = ++generation;
      if (document.hidden) return;
      const granted = await invoke<boolean>("android_status_lyrics_permission", { request: false }).catch(
        () => undefined,
      );
      if (current !== generation || document.hidden) return;
      if (granted === false) {
        useStatusLyrics.setState({ enabled: false });
        addToast({ title: "悬浮窗权限未开启，已关闭状态栏歌词", color: "warning" });
      } else if (granted && pending.size) void flush();
    };
    void check();
    document.addEventListener("visibilitychange", check);
    return () => {
      generation++;
      document.removeEventListener("visibilitychange", check);
      send({ kind: "disable" });
    };
  }, []);

  useEffect(() => {
    send({ kind: "style", style, inPlayer });
  }, [style, inPlayer]);
  useEffect(() => {
    // Native file lyrics arrive directly at the playback service. A suspended
    // WebView must not clear them with an empty or out-of-date sheet on resume.
    if (nativeTrack) {
      lastTrack.current = undefined;
      return;
    }
    if (id && isLoading && id === lastTrack.current) return;
    lastTrack.current = id;
    const rows = id && !isLoading ? statusLyricsSheet(getSheet(false).lines, style.hideTranslation) : [];
    send({ kind: "track", id, rows });
  }, [getSheet, id, isLoading, nativeTrack, style.hideTranslation]);
  useEffect(() => {
    if (nativeTrack) {
      if (offsetTrack) send({ kind: "offset", offset, id: offsetTrack });
    } else send({ kind: "offset", offset });
  }, [nativeTrack, offsetTrack, offset]);

  return null;
}
