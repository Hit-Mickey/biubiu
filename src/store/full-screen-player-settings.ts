import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface FullScreenPlayerSettingsState {
  showLyrics: boolean;
  splitBilingual?: boolean;
  showCover: boolean;
  showBlurredBackground: boolean;
  backgroundColor?: string;
  lyricsColor?: string;
}

interface Actions {
  update: (patch: Partial<FullScreenPlayerSettingsState>) => void;
  reset: () => void;
}

const defaultSettings: FullScreenPlayerSettingsState = {
  showLyrics: true,
  showCover: true,
  showBlurredBackground: true,
  backgroundColor: undefined,
  lyricsColor: "#ffffff",
};

function playerSettings(state: FullScreenPlayerSettingsState) {
  return {
    showLyrics: state.showLyrics,
    splitBilingual: state.splitBilingual,
    showCover: state.showCover,
    showBlurredBackground: state.showBlurredBackground,
    backgroundColor: state.backgroundColor,
    lyricsColor: state.lyricsColor,
  };
}

export const useFullScreenPlayerSettings = create<FullScreenPlayerSettingsState & Actions>()(
  persist(
    set => ({
      ...defaultSettings,
      update: patch => set(patch),
      reset: () => set({ ...defaultSettings, splitBilingual: true }),
    }),
    {
      name: "full-screen-player-settings",
      version: 1,
      migrate: saved => playerSettings({ ...defaultSettings, ...(saved as Partial<FullScreenPlayerSettingsState>) }),
      partialize: state => playerSettings(state),
    },
  ),
);
