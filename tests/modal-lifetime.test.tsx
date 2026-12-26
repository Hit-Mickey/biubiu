import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { PlayData } from "@/store/play-list";

import ConfirmModal from "@/components/confirm-modal";
import LoadOnOpen from "@/components/load-on-open";
import { drawerRows } from "@/components/music-playlist-drawer/rows";
import { useModalStore } from "@/store/modal";

// jsdom has no animation timeline. Drive the player's actual completion callback explicitly.
const animation = vi.hoisted(() => vi.fn());
vi.mock("@heroui/react", async original => {
  const hero = await original<typeof import("@heroui/react")>();
  return {
    ...hero,
    Drawer: (props: ComponentProps<typeof hero.Drawer>) => {
      animation(props.motionProps?.onAnimationComplete);
      return <hero.Drawer {...props} disableAnimation />;
    },
  };
});
vi.mock("@/components/lyrics", () => ({
  default: ({ deferRendering }: { deferRendering: boolean }) => <div data-deferred={deferRendering} />,
}));

let host: HTMLDivElement;
let root: Root;
const store = useModalStore.getState;
const button = (label: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent === label)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useModalStore.setState(useModalStore.getInitialState(), true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reuses a unique queue and collapses duplicate parts only within their source without changing playback data", () => {
  const unique: PlayData[] = [
    { id: "first", type: "mv", title: "第一集", bvid: "BV1", cid: "1" },
    { id: "audio", type: "audio", title: "音频", sid: 1 },
    { id: "BV1", type: "audio", title: "本地", source: "local" },
    { id: "BV1", type: "audio", title: "远程", source: "webdav" },
  ];
  expect(drawerRows(unique)).toBe(unique);
  const legacy = { ...unique[1], sid: "1" } as unknown as PlayData;
  const queue = [
    unique[0],
    { ...unique[0], id: "second", cid: "2", source: "online" as const },
    ...unique.slice(1),
    legacy,
  ];
  expect(drawerRows(queue)).toEqual(unique);
  expect(queue).toHaveLength(6);
});

it("protects new selection and download sessions from late close callbacks", () => {
  store().onOpenFavSelectModal({ rid: 1 });
  store().onOpenVideoPageDownloadModal({ bvid: "BV1", title: "分集", outputFileType: "audio" });
  const previous = store();
  store().onCloseFavSelectModal();
  store().onCloseVideoPageDownloadModal();
  store().onOpenFavSelectModal({ rid: 2 });
  store().onOpenVideoPageDownloadModal({ bvid: "BV2", title: "分集", outputFileType: "video" });
  previous.onFavSelectModalOpenChange(false);
  previous.onVideoPageDownloadModalOpenChange(false);
  expect(store().favSelectModalData?.rid).toBe(2);
  expect(store().videoPageDownloadModalData?.bvid).toBe("BV2");
});

it.each(["change", "close"])("releases modal data on %s without resetting unrelated overlays", method => {
  store().openPlayListDrawer();
  store().onOpenConfirmModal({ title: "清空", onConfirm: vi.fn() });
  store().onOpenFavSelectModal({ rid: 1, onSuccess: vi.fn() });
  store().onOpenVideoPageDownloadModal({ bvid: "BV1", title: "分集", outputFileType: "audio" });
  if (method === "change") {
    store().onConfirmModalOpenChange(false);
    store().onFavSelectModalOpenChange(false);
    store().onVideoPageDownloadModalOpenChange(false);
  } else {
    store().onCloseConfirmModal();
    store().onCloseFavSelectModal();
    store().onCloseVideoPageDownloadModal();
  }
  expect(store()).toMatchObject({
    isConfirmModalOpen: false,
    confirmModalData: null,
    isFavSelectModalOpen: false,
    favSelectModalData: null,
    isVideoPageDownloadModalOpen: false,
    videoPageDownloadModalData: null,
    isPlayListDrawerOpen: true,
  });
});

it("keeps a failed confirmation open and ignores a previous submission after reopening", async () => {
  const old = Promise.withResolvers<boolean>();
  const onConfirm = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const data = { title: "确认移除？", onConfirm };
  store().onOpenConfirmModal(data);
  await act(async () => root.render(<ConfirmModal />));
  await act(async () => button("确认").click());
  expect(button("取消")).toBeDisabled();
  await act(async () => {
    store().onCloseConfirmModal();
    store().onOpenConfirmModal(data);
  });
  expect(button("取消")).toBeEnabled();
  await act(async () => old.resolve(true));
  expect(store().confirmModalData).toBe(data);
  await act(async () => button("确认").click());
  expect(store().isConfirmModalOpen).toBe(true);
  await act(async () => button("确认").click());
  expect(store().confirmModalData).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

const show = (isOpen: boolean, unmountAfterMs?: number) =>
  act(async () => {
    root.render(
      <LoadOnOpen isOpen={isOpen} unmountAfterMs={unmountAfterMs}>
        <input />
      </LoadOnOpen>,
    );
  });

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it("waits only for the first completed desktop player entrance across unmounts", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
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
  const { useFullScreenPlayerSettings } = await import("@/store/full-screen-player-settings");
  useFullScreenPlayerSettings.setState({ showLyrics: true, showSpectrum: false, showBlurredBackground: false });
  usePlayList.setState({
    list: [{ id: "local", type: "audio", source: "local", title: "本地", duration: 120 }],
    playId: "local",
  });
  function Player() {
    const open = useModalStore(state => state.isFullScreenPlayerOpen);
    const lyrics = useTrackLyrics(undefined, false);
    return (
      <LoadOnOpen isOpen={open} unmountAfterMs={350}>
        <FullScreenPlayer lyrics={lyrics} />
      </LoadOnOpen>
    );
  }
  const finish = () => animation.mock.lastCall![0]("enter");
  const deferred = () => document.querySelector("[data-deferred]")?.getAttribute("data-deferred");
  store().openFullScreenPlayer();
  await act(async () => root.render(<Player />));
  expect(deferred()).toBe("true");
  await act(async () => {
    store().closeFullScreenPlayer();
    finish();
  });
  await advance(350);
  await act(async () => store().openFullScreenPlayer());
  expect(deferred()).toBe("true");
  await act(async () => finish());
  expect(deferred()).toBe("false");
  await act(async () => store().closeFullScreenPlayer());
  await advance(350);
  await act(async () => store().openFullScreenPlayer());
  expect(deferred()).toBe("false");
});

it("mounts lazily, finishes exit, cancels a stale timer on reopen and frees the subtree", async () => {
  vi.useFakeTimers();
  await show(false, 350);
  expect(host.firstChild).toBeNull();
  await show(true, 350);
  const input = host.firstChild;
  expect(input).toBeInstanceOf(HTMLInputElement);
  await show(false, 350);
  await advance(349);
  expect(host.firstChild).toBe(input);
  await show(true, 350);
  await advance(350);
  expect(host.firstChild).toBe(input);
  await show(false, 350);
  await advance(350);
  expect(host.firstChild).toBeNull();
  await show(true, 350);
  expect(host.firstChild).not.toBe(input);
});

it("retains local state by default and immediately unmounts non-animated dialogs on opt-in", async () => {
  vi.useFakeTimers();
  await show(true);
  const input = host.querySelector("input")!;
  input.value = "搜索分集";
  await show(false);
  await advance(5000);
  await show(true);
  expect(host.querySelector("input")?.value).toBe("搜索分集");
  await show(false, 0);
  expect(host.firstChild).toBeNull();
});
