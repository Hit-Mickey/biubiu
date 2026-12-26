import type { ReactNode } from "react";

import type { StateCreator } from "zustand";

import { createModalSession } from "./session";

export interface FavSelectModalData {
  /** 资源id */
  rid: string | number;
  /** 2:视频稿件 12:音频 21:视频合集 24:电影/纪录片等 */
  type?: number;
  title?: ReactNode;
  /** 选择收藏夹后的回调函数, selectedFolderIds 为选中的收藏夹id数组 */
  onSuccess?: (selectedFolderIds: number[]) => void;
}

export interface FavSelectModalState {
  isFavSelectModalOpen: boolean;
  favSelectModalId: number;
  favSelectModalData: FavSelectModalData | null;
  onOpenFavSelectModal: (data: FavSelectModalData) => void;
  onFavSelectModalOpenChange: (isOpen: boolean) => void;
  onCloseFavSelectModal: () => void;
}

export const createFavSelectModalSlice: StateCreator<FavSelectModalState> = set => {
  const change = (isOpen: boolean): void => set(isOpen ? { isFavSelectModalOpen: true } : closed);
  const closed = { isFavSelectModalOpen: false, favSelectModalData: null, onFavSelectModalOpenChange: change };
  const start = createModalSession(change);

  return {
    ...closed,
    favSelectModalId: 0,
    onOpenFavSelectModal: data => {
      const { id, onOpenChange } = start();
      set({
        isFavSelectModalOpen: true,
        favSelectModalId: id,
        favSelectModalData: data,
        onFavSelectModalOpenChange: onOpenChange,
      });
    },
    onCloseFavSelectModal: () => set(closed),
  };
};
