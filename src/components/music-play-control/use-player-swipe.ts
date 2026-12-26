import { useRef, type ButtonHTMLAttributes } from "react";

import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

// Bind only to artwork / mini metadata. Keep scrolling, queue menus and seek gestures independent.
export function usePlayerSwipe(
  surface: "mini" | "cover",
  onTap?: VoidFunction,
): ButtonHTMLAttributes<HTMLButtonElement> {
  const origin = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  return {
    onPointerDown(event) {
      suppressClick.current = event.pointerType === "touch" || event.pointerType === "pen";
      origin.current =
        event.isPrimary && suppressClick.current && !event.currentTarget.disabled
          ? { x: event.clientX, y: event.clientY }
          : null;
    },
    onPointerCancel() {
      origin.current = null;
    },
    onPointerUp(event) {
      const start = origin.current;
      origin.current = null;
      if (!start || !event.isPrimary) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      // WebView can omit the synthetic click on the first tap after a swipe dismisses the drawer.
      if (Math.max(Math.abs(dx), Math.abs(dy)) <= 12) {
        onTap?.();
        return;
      }
      if (Math.abs(dx) >= 42 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        const { list, prev, next } = usePlayList.getState();
        if (list.length > 1) void (dx < 0 ? next() : prev());
      } else if (Math.abs(dy) > Math.abs(dx) * 1.3) {
        const modal = useModalStore.getState();
        if (surface === "mini" && dy <= -42) modal.openFullScreenPlayer();
        if (surface === "cover" && dy >= 42) modal.closeFullScreenPlayer();
      }
    },
    onClick(event) {
      if (event.detail === 0 || !suppressClick.current) onTap?.();
      suppressClick.current = false;
    },
  };
}
