import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePlayerSwipe } from "@/components/music-play-control/use-player-swipe";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

const next = vi.fn().mockResolvedValue(undefined);
const prev = vi.fn().mockResolvedValue(undefined);
const tap = vi.fn();
const original = usePlayList.getState();
let root: Root;
let mini: HTMLButtonElement;
let cover: HTMLButtonElement;

function Surface({ surface }: { surface: "mini" | "cover" }) {
  return (
    <button type="button" {...usePlayerSwipe(surface, tap)}>
      {surface}
    </button>
  );
}

function pointer(button: HTMLElement, type: string, x: number, y: number) {
  button.dispatchEvent(
    Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), {
      pointerType: "touch",
      isPrimary: true,
    }),
  );
}

function swipe(button: HTMLElement, dx: number, dy: number) {
  pointer(button, "pointerdown", 100, 100);
  pointer(button, "pointerup", 100 + dx, 100 + dy);
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayList.setState({
    next,
    prev,
    list: [
      { id: "a", title: "a", type: "audio" },
      { id: "b", title: "b", type: "audio" },
    ],
  });
  const host = document.createElement("div");
  root = createRoot(host);
  await act(async () =>
    root.render(
      <>
        <Surface surface="mini" />
        <Surface surface="cover" />
      </>,
    ),
  );
  [mini, cover] = Array.from(host.querySelectorAll("button"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  useModalStore.getState().closeFullScreenPlayer();
  usePlayList.setState(original);
  vi.unstubAllGlobals();
});

describe("手机播放手势", () => {
  it("handles the tap immediately after a swipe even if WebView omits click", () => {
    pointer(mini, "pointerdown", 100, 100);
    pointer(mini, "pointerup", 100, 24);
    pointer(mini, "pointerdown", 105, 102);
    pointer(mini, "pointerup", 105, 102);
    expect(tap).toHaveBeenCalledTimes(1);
    mini.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(tap).toHaveBeenCalledTimes(1);
    mini.click();
    expect(tap).toHaveBeenCalledTimes(2);
  });
  it("switches tracks horizontally without activating the tap target", () => {
    swipe(mini, -72, 5);
    swipe(cover, 90, 3);
    expect(next).toHaveBeenCalledTimes(1);
    expect(prev).toHaveBeenCalledTimes(1);
    expect(tap).not.toHaveBeenCalled();
  });

  it("opens from the bar, closes from the cover and distinguishes short taps", () => {
    swipe(mini, 8, -78);
    expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(true);
    swipe(cover, -6, 100);
    expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(false);
    swipe(cover, 4, 6);
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it("ignores diagonal movement, cancelled gestures and switching in a one-song queue", () => {
    swipe(mini, -80, -80);
    pointer(mini, "pointerdown", 100, 100);
    pointer(mini, "pointercancel", 70, 100);
    pointer(mini, "pointerup", 10, 100);
    usePlayList.setState({ list: usePlayList.getState().list.slice(0, 1) });
    swipe(cover, 100, 3);
    expect(next).not.toHaveBeenCalled();
    expect(prev).not.toHaveBeenCalled();
    expect(tap).not.toHaveBeenCalled();
    expect(useModalStore.getState().isFullScreenPlayerOpen).toBe(false);
  });
});
