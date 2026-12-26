import { create } from "zustand";

interface ProgressState {
  currentTime: number;
  setCurrentTime: (time: number) => void;
  initCurrentTime: () => number;
  saveCurrentTime: () => void;
}

export const usePlayProgress = create<ProgressState>((set, get) => ({
  currentTime: 0,
  initCurrentTime: () => {
    const localStorageTime = localStorage.getItem("play-current-time");
    if (localStorageTime) {
      const parsed = Number(localStorageTime);
      const time = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      set({ currentTime: time });
      return time;
    }

    return 0;
  },
  saveCurrentTime: () => {
    localStorage.setItem("play-current-time", get().currentTime.toString());
  },
  setCurrentTime: (time: number) => set({ currentTime: time }),
}));
