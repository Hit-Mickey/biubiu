import { addToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export const defaultStatusStyle = {
  horizontal: 50,
  vertical: 0,
  width: 200,
  size: 14,
  color: "#ffffff",
  leftAlign: false,
  hideTranslation: false,
  hideInPlayer: true,
};

type StatusStyle = typeof defaultStatusStyle;
type StatusPreferences = {
  style: StatusStyle;
  enabled: boolean;
  requesting: boolean;
  update: (change: Partial<StatusStyle>) => void;
  toggle: (enabled: boolean) => Promise<void>;
};

export const useStatusLyrics = create<StatusPreferences>()(
  persist(
    (set, get) => ({
      style: defaultStatusStyle,
      enabled: false,
      requesting: false,
      update: change => set(state => ({ style: { ...state.style, ...change } })),
      toggle: async enabled => {
        if (!enabled) {
          set({ enabled: false });
          return;
        }
        if (get().requesting) return;
        set({ requesting: true });
        try {
          const allowed = await invoke<boolean>("android_status_lyrics_permission", { request: true });
          set({ enabled: allowed });
          if (!allowed) addToast({ title: "请允许 BiuBiu 显示在其他应用上层", color: "warning" });
        } catch {
          addToast({ title: "无法打开悬浮窗权限设置，请在系统设置中授权", color: "danger" });
        } finally {
          set({ requesting: false });
        }
      },
    }),
    {
      name: "android-status-lyrics",
      partialize: ({ style, enabled }) => ({ style, enabled }),
    },
  ),
);
