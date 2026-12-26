import type { ReactNode } from "react";

import type { StateCreator } from "zustand";

import { createModalSession } from "./session";

export interface ConfirmModalData {
  title: ReactNode;
  description?: ReactNode;
  onConfirm: () => Promise<boolean>;
  confirmText?: string;
  cancelText?: string;
  type?: "warning" | "danger" | "primary";
}

export interface ConfirmModalState {
  isConfirmModalOpen: boolean;
  confirmModalId: number;
  onConfirmModalOpenChange: (isOpen: boolean) => void;
  confirmModalData: ConfirmModalData | null;
  onOpenConfirmModal: (data: ConfirmModalData) => void;
  onCloseConfirmModal: () => void;
}

export const createConfirmModalSlice: StateCreator<ConfirmModalState> = set => {
  const change = (isOpen: boolean): void => set(isOpen ? { isConfirmModalOpen: true } : closed);
  const closed = { isConfirmModalOpen: false, confirmModalData: null, onConfirmModalOpenChange: change };
  const start = createModalSession(change);

  return {
    ...closed,
    confirmModalId: 0,
    onOpenConfirmModal: data => {
      const { id, onOpenChange } = start();
      set({
        isConfirmModalOpen: true,
        confirmModalId: id,
        confirmModalData: data,
        onConfirmModalOpenChange: onOpenChange,
      });
    },
    onCloseConfirmModal: () => set(closed),
  };
};
