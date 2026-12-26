import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { usePlayerVisibility } from "@/components/full-screen-player/use-player-visibility";
import VolumeControl from "@/components/music-volume/control";

let host: HTMLDivElement;
let root: Root;
const step = vi.fn();

function Player({ platform, menu = false, open = true }: { platform: AppPlatForm; menu?: boolean; open?: boolean }) {
  const [volumeOpen, setVolumeOpen] = useState(false);
  const { visible, activityProps } = usePlayerVisibility(open, menu || volumeOpen, platform);
  return (
    <div {...activityProps} data-visible={visible}>
      <div id="background" />
      <button type="button" id="tool">
        设置
      </button>
      <div data-player-controls>
        <div id="progress" />
        {visible && open && (
          <VolumeControl
            volume={0.5}
            onStep={step}
            onMute={vi.fn()}
            onChange={vi.fn()}
            onOpenChange={setVolumeOpen}
            portalContainer={host}
          />
        )}
      </div>
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", { getPlatform: () => "windows" });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const visible = () => host.querySelector("[data-visible]")?.getAttribute("data-visible") === "true";
const send = (target: EventTarget, event: Event) =>
  act(async () => {
    target.dispatchEvent(event);
  });
const hover = (selector: string) => send(host.querySelector(selector)!, new MouseEvent("mouseover", { bubbles: true }));

it.each(["windows", "macos", "linux"] as const)(
  "keeps the controls up while hovering or dragging on %s",
  async platform => {
    vi.stubGlobal("electron", { getPlatform: () => platform });
    await act(async () => root.render(<Player platform={platform} />));
    await advance(2900);
    await hover("#tool");
    await advance(5000);
    expect(visible()).toBe(true);
    await hover("#progress");
    await send(host.querySelector("#progress")!, new MouseEvent("mousemove", { bubbles: true }));
    await advance(5000);
    expect(visible()).toBe(true);
    await send(host.querySelector("#progress")!, new PointerEvent("pointerdown", { bubbles: true, pointerId: 8 }));
    await hover("#background");
    await advance(5000);
    expect(visible()).toBe(true);
    await send(window, new PointerEvent("pointerup", { pointerId: 8 }));
    await advance(2999);
    expect(visible()).toBe(true);
    await advance(1);
    expect(visible()).toBe(false);
    await send(host.querySelector("#background")!, new MouseEvent("mousemove", { bubbles: true }));
    expect(visible()).toBe(true);
  },
);

it.each(["windows", "macos", "linux"] as const)(
  "holds the full player and the volume popup during wheel changes and a drag beyond the popup on %s",
  async platform => {
    vi.stubGlobal("electron", { getPlatform: () => platform });
    await act(async () => root.render(<Player platform={platform} />));
    const button = host.querySelector('[aria-label="静音"]')!;
    await send(button, new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -10 }));
    expect(step).toHaveBeenCalledWith(0.05);
    await advance(6000);
    expect(visible()).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const slider = host.querySelector('[aria-label="音量"]')!;
    await send(slider, new MouseEvent("mouseover", { bubbles: true }));
    await send(slider, new PointerEvent("pointerdown", { bubbles: true, pointerId: 4 }));
    const background = host.querySelector("#background")!;
    await send(slider, new MouseEvent("mouseout", { bubbles: true, relatedTarget: background }));
    await hover("#background");
    await advance(6000);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(visible()).toBe(true);
    await send(window, new PointerEvent("pointerup", { pointerId: 4 }));
    await advance(401);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await advance(3000);
    expect(visible()).toBe(false);
  },
);

it.each([false, true])(
  "keeps the standalone volume control open until the pointer leaves (compact %s)",
  async compact => {
    await act(async () =>
      root.render(<VolumeControl volume={0.5} onStep={step} onMute={vi.fn()} onChange={vi.fn()} compact={compact} />),
    );
    const button = host.querySelector('[aria-label="静音"]')!;
    await hover('[aria-label="静音"]');
    await advance(301);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const slider = document.querySelector('[aria-label="音量"]')!;
    await send(button, new MouseEvent("mouseout", { bubbles: true, relatedTarget: slider }));
    await send(slider, new MouseEvent("mouseover", { bubbles: true, relatedTarget: button }));
    await send(slider, new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }));
    expect(step).toHaveBeenCalledWith(-0.05);
    await advance(6000);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await send(slider, new MouseEvent("mouseout", { bubbles: true, relatedTarget: host }));
    await advance(401);
    expect(button.getAttribute("aria-expanded")).toBe("false");
  },
);

it("suspends pending auto-hide for menus and clears a cancelled drag on close", async () => {
  await act(async () => root.render(<Player platform="windows" />));
  await advance(2800);
  await act(async () => root.render(<Player platform="windows" menu />));
  await advance(6000);
  expect(visible()).toBe(true);
  await act(async () => root.render(<Player platform="windows" />));
  await send(host.querySelector("#progress")!, new PointerEvent("pointerdown", { bubbles: true, pointerId: 2 }));
  await send(window, new PointerEvent("pointercancel", { pointerId: 2 }));
  await advance(3000);
  expect(visible()).toBe(false);
  await act(async () => root.render(<Player platform="windows" open={false} />));
  await act(async () => root.render(<Player platform="windows" />));
  expect(visible()).toBe(true);
});

it("recovers from a release outside the window and restarts the delay on keyboard activity", async () => {
  await act(async () => root.render(<Player platform="windows" />));
  await send(host.querySelector("#progress")!, new PointerEvent("pointerdown", { bubbles: true, pointerId: 3 }));
  await send(window, new Event("blur"));
  await advance(2700);
  await send(host.querySelector("#tool")!, new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp" }));
  await advance(2900);
  expect(visible()).toBe(true);
  await advance(100);
  expect(visible()).toBe(false);
});

it("does not auto-hide the touch controls on Android", async () => {
  vi.stubGlobal("electron", { getPlatform: () => "android" });
  await act(async () => root.render(<Player platform="android" />));
  await send(host.querySelector("#background")!, new MouseEvent("mousemove", { bubbles: true }));
  await advance(12000);
  expect(visible()).toBe(true);
});

it("keeps the progress bar mounted when the real full-screen volume popup is idle outside the footer", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal("electron", {
    getPlatform: () => "windows",
    isMaximized: async () => false,
    isFullScreen: async () => false,
    onWindowMaximizeChange: () => () => {},
    onWindowFullScreenChange: () => () => {},
    getStore: async () => undefined,
  });
  const { default: FullScreenPlayer } = await import("@/components/full-screen-player");
  const { useTrackLyrics } = await import("@/components/lyrics/use-track-lyrics");
  const { usePlayList } = await import("@/store/play-list");
  const { useModalStore } = await import("@/store/modal");
  const { useFullScreenPlayerSettings } = await import("@/store/full-screen-player-settings");
  useFullScreenPlayerSettings.setState({ showLyrics: false, showBlurredBackground: false });
  usePlayList.setState({
    list: [{ id: "test", type: "audio", source: "local", title: "test", duration: 120 }],
    playId: "test",
  });
  useModalStore.getState().openFullScreenPlayer();
  function MountedPlayer() {
    return <FullScreenPlayer lyrics={useTrackLyrics(undefined, false)} />;
  }
  await act(async () => root.render(<MountedPlayer />));
  const button = document.querySelector('.full-player [aria-label="静音"]')!;
  const footer = button.closest("[data-player-controls]")!;
  const background = document.querySelector(".full-player .player-content")!;
  await send(button, new MouseEvent("mouseover", { bubbles: true }));
  await advance(350);
  const slider = background.querySelector('[aria-label="音量"]')!;
  await send(button, new MouseEvent("mouseout", { bubbles: true, relatedTarget: slider }));
  await send(slider, new MouseEvent("mouseover", { bubbles: true, relatedTarget: button }));
  await send(slider, new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -10 }));
  await advance(5500);
  expect(footer).toHaveClass("translate-y-0");
  expect(slider).toBeInTheDocument();
  await send(slider, new MouseEvent("mouseout", { bubbles: true, relatedTarget: background }));
  await send(background, new MouseEvent("mouseover", { bubbles: true, relatedTarget: slider }));
  await advance(410);
  await advance(3000);
  expect(footer).toHaveClass("translate-y-full");
});
