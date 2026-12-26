import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import ProfileFavorites from "@/pages/user-profile/favorites";
import Favorites from "@/pages/video-collection/favorites";
import { useModalStore } from "@/store/modal";

const api = vi.hoisted(() => ({
  id: "10",
  mode: "card",
  get: vi.fn(),
  post: vi.fn(),
  toast: vi.fn(),
  modify: vi.fn(),
  play: vi.fn(),
  playList: vi.fn(),
  addList: vi.fn(),
  operations: vi.fn(),
  grid: vi.fn(),
  card: vi.fn(),
  row: vi.fn(),
}));
vi.mock("react-router", () => ({ useParams: vi.fn(() => ({ id: api.id })), useNavigate: vi.fn() }));
vi.mock("@/service/request", () => ({ apiRequest: { get: api.get, post: api.post } }));
vi.mock("@heroui/react", () => ({ addToast: api.toast, useDisclosure: vi.fn(() => ({})), Spinner: () => null }));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => api.mode) }));
vi.mock("@/store/user", () => ({ useUser: vi.fn(() => ({ mid: 9 })) }));
vi.mock("@/store/favorite", () => ({
  useFavoritesStore: Object.assign(() => vi.fn(), { getState: () => ({ modifyCreatedFavorite: api.modify }) }),
}));
vi.mock("@/store/play-list", () => ({
  usePlayList: Object.assign((select: (s: typeof api) => unknown) => select(api), { getState: () => api }),
}));
vi.mock("@/components/scroll-container", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@/components/favorites-edit-modal", () => ({ default: () => null }));
vi.mock("@/pages/video-collection/header", () => ({ default: () => null }));
vi.mock("@/pages/video-collection/operation", () => ({ default: api.operations }));
vi.mock("@/components/virtual-grid-page-list", () => ({ default: api.grid }));
vi.mock("@/components/virtual-page-list", () => ({ default: api.grid }));
vi.mock("@/components/music-card", () => ({ default: api.card }));
vi.mock("@/components/music-list-item", () => ({ default: api.row }));
vi.mock("@/components/music-list-item/header", () => ({ default: () => null }));
vi.mock("@/pages/user-profile/grid-card", () => ({ default: () => null }));

let root: Root;
const operations = () => api.operations.mock.lastCall![0];
const grid = () => api.grid.mock.lastCall![0];
const calls = (path: string) => api.get.mock.calls.filter(([url]) => url.endsWith(path)).map(([, config]) => config);
const folder = (id: string) => ({ code: 0, data: { id: Number(id), title: id, media_count: 10, upper: { mid: 9 } } });
const media = (id: number) => ({
  id,
  title: `歌曲${id}`,
  type: 2,
  attr: 0,
  bvid: `BV${id}`,
  cover: "封面",
  intro: "很长的简介",
  upper: { mid: 9, name: "作者", face: "头像" },
  cnt_info: { play: 100 },
  duration: 123,
  fav_time: 456,
});
const page = (id: number, more = true) => ({ data: { medias: [media(id)], has_more: more } });
const open = (id = "10") =>
  act(async () => {
    api.id = id;
    root.render(<Favorites />);
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  api.mode = "card";
  api.id = "10";
  api.grid.mockImplementation(({ items, renderItem }) => (items.length ? renderItem(items[0], 0) : null));
});

afterEach(async () => {
  await act(async () => root.unmount());
  useModalStore.setState(useModalStore.getInitialState(), true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ignores superseded responses, keeps the latest filter and prevents duplicate pagination", async () => {
  const old = Promise.withResolvers<unknown>();
  const search = Promise.withResolvers<unknown>();
  const next = Promise.withResolvers<unknown>();
  api.get.mockImplementation((url, { params }) => {
    if (url.endsWith("/info")) return folder(api.id);
    if (params.pn === 2) return next.promise;
    if (params.order === "view") return page(3);
    return params.keyword ? search.promise : old.promise;
  });
  await open();
  await act(async () => operations().onKeywordSearch("歌"));
  await act(async () => operations().onOrderChange("view"));
  const lists = calls("/list");
  expect(lists.map(c => c.signal.aborted)).toEqual([true, true, false]);
  expect(lists[2].params).toMatchObject({ media_id: "10", order: "view", keyword: "歌", pn: 1 });
  expect(grid().items[0]).not.toHaveProperty("intro");
  expect(grid().items[0]).not.toHaveProperty("upper");
  expect(api.card.mock.lastCall![0]).toMatchObject({
    title: "歌曲3",
    bvid: "BV3",
    duration: 123,
    time: 456,
    ownerName: "作者",
    ownerMid: 9,
    playCount: 100,
  });
  await act(async () => {
    grid().onLoadMore();
    grid().onLoadMore();
  });
  expect(calls("/list")).toHaveLength(4);
  expect(calls("/list")[3].params).toMatchObject({ order: "view", keyword: "歌", pn: 2 });
  await act(async () => {
    old.resolve(page(1));
    search.reject(new Error("旧搜索"));
  });
  expect(grid().loading).toBe(true);
  expect(api.toast).not.toHaveBeenCalled();
  await act(async () => next.resolve(page(4, false)));
  expect(grid().items.map(item => item.id)).toEqual([3, 4]);
  expect(grid().hasMore).toBe(false);
  api.mode = "compact";
  await open();
  expect(api.row.mock.lastCall![0]).toMatchObject({ title: "歌曲3", upMid: 9, upName: "作者", playCount: 100 });
  api.row.mock.lastCall![0].onPress();
  expect(api.play).toHaveBeenCalledWith(expect.objectContaining({ bvid: "BV3", playCount: 100, ownerMid: 9 }));
});

it("isolates a new folder from late list, header and selection callbacks and keeps current errors visible", async () => {
  const info = Promise.withResolvers<unknown>();
  const old = Promise.withResolvers<unknown>();
  api.get.mockImplementation((url, { params }) => {
    if (url.endsWith("/info")) return params.media_id === "11" ? info.promise : folder(params.media_id);
    if (params.keyword) throw new Error("当前错误");
    return params.media_id === "11" ? old.promise : page(1);
  });
  await open();
  await act(async () => api.card.mock.lastCall![0].onMenuAction("favorite"));
  const moved = useModalStore.getState().favSelectModalData!.onSuccess!;
  await open("11");
  expect(grid().items).toEqual([]);
  await open("12");
  expect(calls("/list")[1].signal.aborted).toBe(true);
  expect(calls("/info")[1].signal.aborted).toBe(true);
  await act(async () => {
    old.resolve(page(99));
    info.resolve(folder("11"));
    moved([]);
  });
  expect(grid().items.map(item => item.id)).toEqual([1]);
  expect(api.modify.mock.calls.map(([item]) => item.id)).toEqual([10, 12]);
  await act(async () => operations().onKeywordSearch("歌"));
  expect(api.toast).toHaveBeenCalledWith({ title: "当前错误", color: "danger" });
  expect(grid().loading).toBe(false);
  expect(grid().hasMore).toBe(false);
});

it("shares one in-flight read for play/add, releases it on completion and discards results after leaving", async () => {
  const pending = Promise.withResolvers<unknown>();
  api.get.mockImplementation(url => {
    if (url.endsWith("/info")) return folder(api.id);
    if (url.endsWith("/list")) return page(1);
    if (url.endsWith("/ids")) return { code: 0, data: [{ id: 1, type: 2 }] };
    return calls("/infos").length === 1 ? { code: 0, data: [media(1)] } : pending.promise;
  });
  await open();
  await act(async () => {
    await Promise.all([operations().onPlayAll(), operations().onAddToPlayList()]);
  });
  expect(calls("/ids")).toHaveLength(1);
  expect(api.playList).toHaveBeenCalledTimes(1);
  expect(api.addList).toHaveBeenCalledTimes(1);
  expect(api.toast).toHaveBeenCalledWith({ title: "已添加 1 首到播放列表", color: "success" });
  await act(async () => {
    void operations().onPlayAll();
  });
  expect(calls("/infos")).toHaveLength(2);
  await act(async () => root.render(null));
  expect(calls("/infos")[1].signal.aborted).toBe(true);
  await act(async () => pending.resolve({ code: 0, data: [media(2)] }));
  expect(api.playList).toHaveBeenCalledTimes(1);
  expect(api.toast).toHaveBeenCalledTimes(1);
});

it("disposes the profile's pending next page without a late error toast", async () => {
  const pending = Promise.withResolvers<unknown>();
  const card = { id: 1, title: "列表", cover: "封面", media_count: 2, ctime: 10 };
  api.get
    .mockResolvedValueOnce({ data: { count: 2, list: [{ ...card, recent_fav: [media(1)] }] } })
    .mockReturnValueOnce(pending.promise);
  await act(async () => root.render(<ProfileFavorites getScrollElement={() => null} />));
  expect(grid().items).toEqual([card]);
  await act(async () => grid().onLoadMore());
  expect(calls("/created/list")[1].params).toMatchObject({ up_mid: 10, pn: 2 });
  await act(async () => root.render(null));
  expect(calls("/created/list")[1].signal.aborted).toBe(true);
  await act(async () => pending.reject(new Error("已离开")));
  expect(api.toast).not.toHaveBeenCalled();
});
