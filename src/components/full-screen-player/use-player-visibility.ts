import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

import { usePointerHold } from "@/common/hooks/use-pointer-hold";

export function usePlayerVisibility(open: boolean, menuOpen: boolean, platform: AppPlatForm) {
  const [visible, setVisible] = useState(true);
  const timer = useRef<number | undefined>(undefined);
  const overControls = useRef(false);
  const enabled = open && platform !== "android";
  const { held, onPointerDownCapture } = usePointerHold(enabled);

  const cancelHide = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  const scheduleHide = useCallback(() => {
    cancelHide();
    if (!enabled || held || menuOpen || overControls.current) return;
    timer.current = window.setTimeout(() => setVisible(false), 3000);
  }, [cancelHide, enabled, held, menuOpen]);

  useEffect(() => {
    if (!open) overControls.current = false;
    setVisible(true);
    scheduleHide();
    return cancelHide;
  }, [open, scheduleHide, cancelHide]);

  const show = () => {
    if (!visible) setVisible(true);
    scheduleHide();
  };

  const onMouseActivity = (event: MouseEvent<HTMLElement>) => {
    const target = event.target;
    // React also forwards events from controls rendered into a portal.
    const over =
      target instanceof Element &&
      (!event.currentTarget.contains(target) || !!target.closest("[data-player-controls], button, [role=slider]"));
    if (event.type === "mouseover" && overControls.current === over) return;
    overControls.current = over;
    show();
  };

  const onMouseLeave = () => {
    overControls.current = false;
    scheduleHide();
  };

  return {
    visible,
    activityProps: enabled
      ? {
          onMouseOverCapture: onMouseActivity,
          onMouseMoveCapture: onMouseActivity,
          onMouseLeave,
          onPointerDownCapture,
          onWheelCapture: show,
          onKeyDownCapture: show,
        }
      : {},
  };
}
