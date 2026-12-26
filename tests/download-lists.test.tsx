import { act, useImperativeHandle, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CollectionType } from "@/common/constants/collection";
import DownloadList from "@/pages/download-list";
import DownloadSelectModal from "@/pages/video-collection/download-select-modal";
import { useModalStore } from "@/store/modal";

import "@testing-library/jest-dom/vitest";

const api = vi.hoisted(() => ({ favorites: vi.fn(), archives: vi.fn(), toast: vi.fn() }));
vi.mock("@/common/utils/fav", () => ({ getAllFavMedia: api.favorites }));
vi.mock("@/service/user-video-archives-list", () => ({ getUserVideoArchivesList: api.archives }));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => "Downloads") }));
vi.mock("@heroui/react", async original => ({
  ...(await original<typeof import("@heroui/react")>()),
  addToast: api.toast,
}));

// jsdom 没有布局。只替代滚动视口，保留 ScrollContainer、TanStack 和 HeroUI 的实际交互。
vi.mock("overlayscrollbars-react", () => ({
  OverlayScrollbarsComponent: ({ ref, events, children }: any) => {
    const viewport = useRef<HTMLDivElement>(null);
    const instance = { elements: () => ({ viewport: viewport.current }) };
    useImperativeHandle(ref, () => ({ osInstance: () => (viewportReady ? instance : null) }));
    return (
      <div data-viewport ref={viewport} onScroll={() => events.scroll(instance)}>
        {children}
      </div>
    );
  },
}));

const bridge = {
  addMediaDownloadTaskList: vi.fn(),
  getMediaDownloadTaskList: vi.fn(),
  syncMediaDownloadTaskList: vi.fn(),
  pauseMediaDownloadTask: vi.fn(),
  resumeMediaDownloadTask: vi.fn(),
  retryMediaDownloadTask: vi.fn(),
  cancelMediaDownloadTask: vi.fn(),
  clearMediaDownloadTaskList: vi.fn(),
  showFileInFolder: vi.fn(),
  openExternal: vi.fn(),
  openDirectory: vi.fn(),
};
const close = vi.fn();
const unsubscribe = vi.fn();
let host: HTMLDivElement;
let root: Root;
let rowHeight: number;
let viewportReady: boolean;
const viewport = () => document.querySelector<HTMLElement>("[data-viewport]")!;
const row = (index: number) => viewport().querySelector<HTMLElement>(`[data-index="${index}"]`)!;
const click = (element: HTMLElement) => act(async () => element.click());
const scroll = (top: number) =>
  act(async () => {
    viewport().scrollTop = top;
    viewport().dispatchEvent(new Event("scroll"));
  });
const cover = (index: number) => `//example.invalid/bfs/archive/${index}.jpg`;
const tasks = (length: number): MediaDownloadTask[] =>
  Array.from({ length }, (_, index) => ({
    id: `task-${index}`,
    title: `文件${index}`,
    outputFileType: index % 2 ? "audio" : "video",
    status: "waiting",
    cover: cover(index),
    bvid: `BV${index}`,
  }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", bridge);
  bridge.syncMediaDownloadTaskList.mockReturnValue(unsubscribe);
  rowHeight = 64;
  viewportReady = true;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-viewport")) return 320;
    if (this.tagName === "TR") return rowHeight;
    return parseInt(this.style.height) || 0;
  });
  vi.spyOn(HTMLTableSectionElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 140 - viewport().scrollTop, 960, 0),
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useModalStore.getState().onCloseConfirmModal();
  delete document.documentElement.dataset.platform;
  vi.unstubAllGlobals();
});

const modal = (outputFileType: MediaDownloadOutputFileType, type = CollectionType.Favorite, isOpen = true) =>
  act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/collection/42"]}>
        <Routes>
          <Route
            path="/collection/:id"
            element={
              <DownloadSelectModal type={type} outputFileType={outputFileType} isOpen={isOpen} onOpenChange={close} />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );

const download = () => click(Array.from(document.querySelectorAll("button")).find(b => b.textContent === "下载")!);
const all = () => Array.from(document.querySelectorAll("label")).find(label => label.textContent === "全选")!;

it("keeps selection and the original cover URLs across a long virtualized collection", async () => {
  api.favorites.mockResolvedValue(tasks(1000).map(item => ({ ...item, type: "mv" })));
  await modal("audio");
  expect(api.favorites).toHaveBeenCalledWith({ id: "42" });
  expect(viewport().querySelectorAll("[data-index]").length).toBeLessThan(16);
  expect(row(0).querySelector("input")).toBeChecked();
  expect(row(999)).toBeNull();
  await click(row(0).querySelector("span")!);
  expect(row(0).querySelector("input")).not.toBeChecked();
  await scroll(74000 - 320);
  expect(row(0)).toBeNull();
  await click(row(999).querySelector("input")!);
  expect(row(999).querySelector("input")).not.toBeChecked();
  await scroll(0);
  expect(row(0).querySelector("input")).not.toBeChecked();
  await click(row(0).querySelector("label")!);
  await download();
  const [submitted] = bridge.addMediaDownloadTaskList.mock.calls[0];
  expect(submitted).toHaveLength(999);
  expect(submitted[0].bvid).toBe("BV1");
  expect(submitted.at(-1)).toEqual({ outputFileType: "audio", bvid: "BV0", title: "文件0", cover: cover(0) });
  expect(close).toHaveBeenCalledWith(false);
});

it("discards closed requests, filters video favorites and selects all beyond the viewport", async () => {
  const stale = Promise.withResolvers<unknown>();
  const mixed = [{ type: "audio", sid: 7, title: "纯音频" }, ...tasks(150).map(item => ({ ...item, type: "mv" }))];
  api.favorites.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(mixed);
  await modal("audio");
  await modal("audio", CollectionType.Favorite, false);
  await modal("video");
  await act(async () => stale.resolve([{ type: "audio", sid: 8, title: "旧收藏" }]));
  expect(row(0)).toHaveTextContent("文件0");
  await click(all());
  expect(row(0).querySelector("input")).not.toBeChecked();
  await download();
  expect(bridge.addMediaDownloadTaskList).not.toHaveBeenCalled();
  await click(all());
  await download();
  const [submitted] = bridge.addMediaDownloadTaskList.mock.calls[0];
  expect(submitted).toHaveLength(150);
  expect(submitted.at(-1)).toMatchObject({ outputFileType: "video", bvid: "BV149" });
});

it("keeps audio ids and archive video ids when changing the download source", async () => {
  api.favorites.mockResolvedValueOnce([{ type: "audio", sid: 9, title: "音频", cover: cover(9) }]);
  await modal("audio");
  await download();
  expect(bridge.addMediaDownloadTaskList).toHaveBeenLastCalledWith([
    { outputFileType: "audio", sid: 9, title: "音频", cover: cover(9) },
  ]);
  api.archives.mockResolvedValueOnce({ code: 0, data: { medias: tasks(2) } });
  await modal("video", CollectionType.VideoCollections);
  expect(api.archives).toHaveBeenCalledWith({ season_id: 42 });
  await click(row(0).querySelector("input")!);
  await download();
  expect(bridge.addMediaDownloadTaskList).toHaveBeenLastCalledWith([
    { outputFileType: "video", bvid: "BV1", title: "文件1", cover: cover(1) },
  ]);
});

it("loads only intersecting thumbnails and keeps existing image variants untouched", async () => {
  const reveal = new Map<Element, () => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      target?: Element;
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: Element) {
        this.target = target;
        reveal.set(target, () => this.callback([{ isIntersecting: true }]));
      }
      disconnect() {
        if (this.target) reveal.delete(this.target);
      }
    },
  );
  const list = tasks(200);
  list[1].cover += "@96w.webp";
  list[2].cover = undefined;
  bridge.getMediaDownloadTaskList.mockResolvedValue(list);
  await act(async () => root.render(<DownloadList />));
  expect(host.querySelectorAll("img")).toHaveLength(0);
  const show = (index: number) => Array.from(reveal).find(([element]) => row(index).contains(element))![1]();
  await act(async () => {
    show(0);
    show(1);
  });
  expect(row(0).querySelector("img")).toHaveAttribute("src", `https:${cover(0)}@144w_144h_1c.avif`);
  expect(row(1).querySelector("img")).toHaveAttribute("src", `https:${list[1].cover}`);
  expect(host.querySelectorAll("img")).toHaveLength(2);
  const pending = Array.from(reveal.keys());
  await scroll(6400);
  expect(pending.every(element => !reveal.has(element))).toBe(true);
  expect(host.querySelectorAll("img")).toHaveLength(0);
});

it("shows the first downloads even if the scroll viewport initializes after the list", async () => {
  viewportReady = false;
  bridge.getMediaDownloadTaskList.mockResolvedValue(tasks(30));
  await act(async () => root.render(<DownloadList />));
  expect(row(0)).toBeNull();
  viewportReady = true;
  await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  expect(row(0)).toHaveTextContent("文件0");
});

it("renders only the current download window and keeps live updates for offscreen tasks", async () => {
  bridge.getMediaDownloadTaskList.mockResolvedValue(tasks(1000));
  await act(async () => root.render(<DownloadList />));
  expect(row(0)).toHaveTextContent("文件0");
  expect(row(500)).toBeNull();
  expect(host.querySelectorAll("tbody tr").length).toBeLessThan(16);
  const [sync] = bridge.syncMediaDownloadTaskList.mock.calls[0];
  await act(async () =>
    sync({ type: "update", data: [{ id: "task-500", status: "downloading", downloadProgress: 37 }] }),
  );
  await scroll(140 + 500 * 64);
  expect(row(0)).toBeNull();
  expect(row(500)).toHaveTextContent("文件500");
  expect(row(500)).toHaveTextContent("37%");
  expect(row(500)).toHaveAttribute("aria-rowindex", "502");
  expect(host.querySelector(".download-table")).toHaveAttribute("aria-rowcount", "1001");
  expect(host.querySelector("tbody")).toHaveClass("before:table-row", "after:table-row");
  const style = host.querySelector<HTMLElement>('[style*="--download-before"]')!.style;
  expect(style.getPropertyValue("--download-before")).toBe(`${496 * 64}px`);
  expect(style.getPropertyValue("--download-after")).toBe(`${(1000 - 509) * 64}px`);
  expect(host.querySelector('[aria-label="返回顶部"]')).toBeInTheDocument();
  await click(row(500).querySelector('[aria-label="暂停"]')!);
  expect(bridge.pauseMediaDownloadTask).toHaveBeenCalledWith("task-500");
  await scroll(0);
  await scroll(140 + 500 * 64);
  expect(row(500).querySelector('[aria-label="删除"]')).toBeDisabled();
  await act(async () => sync({ type: "update", data: [{ id: "task-500", status: "downloadPaused" }] }));
  await click(row(500).querySelector('[aria-label="继续"]')!);
  expect(bridge.resumeMediaDownloadTask).toHaveBeenCalledWith("task-500");
  await act(async () => sync({ type: "full", data: [] }));
  expect(host).toHaveTextContent("暂无内容");
  expect(host.querySelector("tbody [data-index]")).toBeNull();
  await act(async () => root.render(null));
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("remeasures new task rows when a full update replaces the same number of records", async () => {
  const initial = Promise.withResolvers<MediaDownloadTask[]>();
  bridge.getMediaDownloadTaskList.mockReturnValue(initial.promise);
  await act(async () => root.render(<DownloadList />));
  const [sync] = bridge.syncMediaDownloadTaskList.mock.calls[0];
  await act(async () => sync({ type: "full", data: tasks(150) }));
  const mounted = host.querySelectorAll("tbody tr").length;
  rowHeight = 100;
  const replacement = tasks(150).map(item => ({ ...item, id: `new-${item.id}`, title: `替换${item.title}` }));
  await act(async () => sync({ type: "full", data: replacement }));
  await act(async () => initial.resolve(tasks(1)));
  expect(row(0)).toHaveTextContent("替换文件0");
  expect(host.querySelectorAll("tbody tr").length).toBeLessThan(mounted);
  await click(row(0).querySelector('[aria-label="删除"]')!);
  expect(bridge.cancelMediaDownloadTask).toHaveBeenCalledWith("new-task-0");
});

it("measures wrapped phone rows and preserves filtered operations, links and file details", async () => {
  document.documentElement.dataset.platform = "android";
  vi.stubGlobal("innerWidth", 375);
  rowHeight = 100;
  const list = tasks(200);
  Object.assign(list[1], {
    sid: 9,
    status: "completed",
    audioCodecs: "flac",
    totalBytes: 1234,
    createdTime: 1700000000000,
    savePath: "Downloads/1.flac",
  });
  Object.assign(list[3], { status: "failed", error: "任务失败" });
  Object.assign(list[5], { status: "downloading" });
  bridge.getMediaDownloadTaskList.mockResolvedValue(list);
  await act(async () => root.render(<DownloadList />));
  await click(host.querySelector('input[value="audio"]')!);
  expect(row(0)).toHaveTextContent("文件1");
  expect(row(0)).toHaveTextContent("flac");
  expect(row(0).querySelector(".download-file-details")).toHaveTextContent("· 2023-11");
  const style = host.querySelector<HTMLElement>('[style*="--download-before"]')!.style;
  const mounted = host.querySelectorAll("tbody tr").length;
  const extraHeight = parseInt(style.getPropertyValue("--download-after")) + mounted * rowHeight - 100 * 84;
  expect(extraHeight).toBeGreaterThanOrEqual(mounted * (rowHeight - 84));
  await click(row(0).querySelector("span")!);
  expect(bridge.openExternal).toHaveBeenCalledWith("https://www.bilibili.com/audio/au9");
  await click(row(0).querySelector('[aria-label="打开文件"]')!);
  expect(bridge.showFileInFolder).toHaveBeenCalledWith("Downloads/1.flac");
  await click(row(1).querySelector('[aria-label="重试"]')!);
  expect(bridge.retryMediaDownloadTask).toHaveBeenCalledWith("task-3");
  await click(row(2).querySelector('[aria-label="删除"]')!);
  expect(bridge.cancelMediaDownloadTask).not.toHaveBeenCalled();
  await act(async () => {
    await useModalStore.getState().confirmModalData!.onConfirm();
  });
  expect(bridge.cancelMediaDownloadTask).toHaveBeenCalledWith("task-5");
  await scroll(140 + 84 * 60);
  const first = Number(host.querySelector<HTMLElement>("tbody tr")!.dataset.index);
  expect(parseInt(style.getPropertyValue("--download-before"))).toBe(first * 84 + extraHeight);
  await scroll(0);
  await click(host.querySelector('input[value="video"]')!);
  expect(row(0)).toHaveTextContent("文件0");
  await click(host.querySelector('[title="Downloads"]')!);
  expect(bridge.openDirectory).toHaveBeenCalledWith("Downloads");
  await click(host.querySelector('[aria-label="清空记录"]')!);
  expect(bridge.clearMediaDownloadTaskList).toHaveBeenCalledOnce();
});
