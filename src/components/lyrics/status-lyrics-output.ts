import { useEffect } from "react";

import { addToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";

import { useStatusLyrics } from "@/store/status-lyrics";

import type { TrackLyrics } from "./use-track-lyrics";

import { statusLyricsSheet } from "./status-lyrics-sheet";

type Update =
  | { kind: "style"; style: ReturnType<typeof useStatusLyrics.getState>["style"]; inPlayer: boolean }
  | { kind: "track"; id?: string; rows: ReturnType<typeof statusLyricsSheet> }
  | { kind: "offset"; offset: number }
  | { kind: "disable" };

// Serialize IPC so a slow track change cannot overwrite a newer song. Coalesce slider events.
const pending = new Map<Update["kind"], Update>();
let sending = false;

async function send(update: Update) {
  if (update.kind === "disable") pending.clear();
  pending.set(update.kind, update);
  if (sending) return;
  sending = true;
  try {
    for (const [kind, payload] of pending) {
      pending.delete(kind);
      await invoke("android_status_lyrics", { payload });
    }
  } catch {
    pending.clear();
    if (useStatusLyrics.getState().enabled) {
      useStatusLyrics.setState({ enabled: false });
      addToast({ title: "悬浮窗歌词启动失败，请检查悬浮窗权限", color: "warning" });
    }
  } finally {
    sending = false;
  }
}

export default function StatusLyricsOutput({
  lyrics: { getSheet, isLoading, offset },
  id,
  inPlayer,
}: {
  lyrics: TrackLyrics;
  id?: string;
  inPlayer: boolean;
}) {
  const style = useStatusLyrics(state => state.style);
  useEffect(() => {
    let active = true;
    const check = async () => {
      if (document.hidden) return;
      const granted = await invoke<boolean>("android_status_lyrics_permission", { request: false }).catch(() => false);
      if (active && !granted) {
        useStatusLyrics.setState({ enabled: false });
        addToast({ title: "悬浮窗权限未开启，已关闭状态栏歌词", color: "warning" });
      }
    };
    void check();
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", check);
      void send({ kind: "disable" });
    };
  }, []);

  useEffect(() => {
    void send({ kind: "style", style, inPlayer });
  }, [style, inPlayer]);
  useEffect(() => {
    const rows = id && !isLoading ? statusLyricsSheet(getSheet(false).lines, style.hideTranslation) : [];
    void send({ kind: "track", id, rows });
  }, [getSheet, id, isLoading, style.hideTranslation]);
  useEffect(() => {
    void send({ kind: "offset", offset });
  }, [offset]);

  return null;
}
