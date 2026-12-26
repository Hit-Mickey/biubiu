import { useEffect, useState, type PointerEventHandler } from "react";

// Sliders can keep dragging outside their original element or lose pointer capture.
export function usePointerHold(enabled: boolean) {
  const [pointer, setPointer] = useState<number>();
  useEffect(() => {
    if (pointer === undefined) return;
    const reset = () => setPointer(undefined);
    if (!enabled) return reset();
    const release = (event: PointerEvent) => {
      if (event.pointerId === pointer) reset();
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", reset);
    };
  }, [enabled, pointer]);

  const onPointerDownCapture: PointerEventHandler = event => {
    if (event.button === 0) setPointer(event.pointerId);
  };
  return { held: enabled && pointer !== undefined, onPointerDownCapture: enabled ? onPointerDownCapture : undefined };
}
