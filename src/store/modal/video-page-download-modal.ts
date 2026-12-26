import type { StateCreator } from "zustand";

import { createModalSession } from "./session";

interface DownloadData {
  outputFileType: MediaDownloadOutputFileType;
  title: string;
  cover?: string;
  bvid: string;
}

export interface VideoPageDownloadModalState {
  videoPageDownloadModalData: DownloadData | null;
  isVideoPageDownloadModalOpen: boolean;
  videoPageDownloadModalId: number;
  onOpenVideoPageDownloadModal: (data: DownloadData) => void;
  onVideoPageDownloadModalOpenChange: (isOpen: boolean) => void;
  onCloseVideoPageDownloadModal: () => void;
}

export const createVideoPageDownloadModalSlice: StateCreator<VideoPageDownloadModalState> = set => {
  const change = (isOpen: boolean): void => set(isOpen ? { isVideoPageDownloadModalOpen: true } : closed);
  const closed = {
    isVideoPageDownloadModalOpen: false,
    videoPageDownloadModalData: null,
    onVideoPageDownloadModalOpenChange: change,
  };
  const start = createModalSession(change);

  return {
    ...closed,
    videoPageDownloadModalId: 0,
    onOpenVideoPageDownloadModal: data => {
      const { id, onOpenChange } = start();
      set({
        isVideoPageDownloadModalOpen: true,
        videoPageDownloadModalId: id,
        videoPageDownloadModalData: data,
        onVideoPageDownloadModalOpenChange: onOpenChange,
      });
    },
    onCloseVideoPageDownloadModal: () => set(closed),
  };
};
