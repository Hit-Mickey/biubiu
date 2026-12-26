import { expect, it, vi } from "vitest";

import { getAllFavMedia } from "@/common/utils/fav";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/service/request", () => ({ apiRequest: { get } }));

const ids = (count: number) => ({
  code: 0,
  data: Array.from({ length: count }, (_, i) => ({ id: i + 1, type: i % 2 ? 12 : 2 })),
});
const media = (id: number, type = 2) => ({
  id,
  type,
  attr: 0,
  title: `收藏${id}`,
  bv_id: `BV${id}`,
  cover: "封面",
  upper: { name: "作者", mid: 123, face: "头像" },
  cnt_info: { play: 0 },
  intro: "不应保留的简介",
});

it("projects each completed batch immediately, skips failed batches and preserves order", async () => {
  const input = ids(252);
  input.data.unshift({ id: 0, type: 21 });
  const batches = Array.from({ length: 6 }, () => Promise.withResolvers<unknown>());
  const resources: string[] = [];
  get.mockResolvedValueOnce(input).mockImplementation((_url, { params }) => {
    resources.push(params.resources);
    return batches[resources.length - 1].promise;
  });
  const reading = getAllFavMedia({ id: "42" });
  await vi.waitFor(() => expect(resources).toHaveLength(4));
  expect(get).toHaveBeenCalledWith("/x/v3/fav/resource/ids", { params: { media_id: 42, platform: "web" } });
  expect(resources[0].split(",")).toHaveLength(50);
  expect(resources[0]).toMatch(/^1:2,2:12,/);
  const early = media(152, 12);
  batches[3].resolve({ code: 0, data: [early] });
  await vi.waitFor(() => expect(resources).toHaveLength(5));
  early.title = "已处理的响应";
  batches[1].reject(new Error("单批网络失败"));
  batches[2].resolve({ code: -403, data: [media(101)] });
  batches[0].resolve({ code: 0, data: [media(1), { ...media(2), attr: 9 }, media(3, 24)] });
  batches[4].resolve({ code: 0, data: null });
  batches[5].resolve({ code: 0, data: [{ ...media(251), bvid: "新字段" }, media(252, 12)] });
  const result = await reading;
  expect(resources[5]).toBe("251:2,252:12");
  expect(result.map(item => item.title)).toEqual(["收藏1", "收藏152", "收藏251", "收藏252"]);
  const fields = { ownerName: "作者", ownerMid: 123, playCount: 0, cover: "封面" };
  expect(result[0]).toEqual({ ...fields, title: "收藏1", type: "mv", bvid: "BV1" });
  expect(result[1]).toEqual({ ...fields, title: "收藏152", type: "audio", sid: 152 });
  const downloads = result.map(({ bvid, sid, title, cover }) => ({ bvid, sid, title, cover }));
  expect(downloads[2]).toEqual({ bvid: "新字段", sid: undefined, title: "收藏251", cover: "封面" });
  expect(downloads[3]).toEqual({ bvid: undefined, sid: 252, title: "收藏252", cover: "封面" });
});

it("shares four slots across folders and cancels a queued caller without affecting the others", async () => {
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  get.mockImplementation(async (url: string, { params }) => {
    active++;
    peak = Math.max(peak, active);
    try {
      if (url.endsWith("/ids")) return ids(300);
      await gate.promise;
      return { code: 0, data: [media(Number(params.resources.split(":")[0]))] };
    } finally {
      active--;
    }
  });
  const sidebar = getAllFavMedia({ id: "1" });
  const page = getAllFavMedia({ id: "2", signal: new AbortController().signal });
  await vi.waitFor(() => expect(active).toBe(4));
  const controller = new AbortController();
  const cancelled = getAllFavMedia({ id: "1", signal: controller.signal });
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  gate.resolve();
  const [first, second] = await Promise.all([sidebar, page]);
  expect(first).toHaveLength(6);
  expect(second).toEqual(first);
  expect(peak).toBe(4);
  expect(get).toHaveBeenCalledTimes(14);
});

it("passes the signal outside the query and stops dispatching after cancellation, even on late success", async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = Promise.withResolvers<unknown>();
  get.mockResolvedValueOnce(ids(600)).mockReturnValue(pending.promise);
  const reading = getAllFavMedia({ id: "5", signal });
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(5));
  for (const [, config] of get.mock.calls) {
    expect(config.signal).toBe(signal);
    expect(config.params).not.toHaveProperty("signal");
  }
  controller.abort();
  pending.resolve({ code: 0, data: [media(1)] });
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  await expect(getAllFavMedia({ id: "5", signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(get).toHaveBeenCalledTimes(5);
});

it("distinguishes a rejected ID lookup from empty, unsupported or inaccessible folders", async () => {
  get
    .mockRejectedValueOnce(new Error("网络失败"))
    .mockResolvedValueOnce({ code: -403, data: null })
    .mockResolvedValueOnce(ids(0))
    .mockResolvedValueOnce({ code: 0, data: [{ id: 1, type: 21 }] });
  await expect(getAllFavMedia({ id: "1" })).rejects.toThrow("网络失败");
  for (const id of ["2", "3", "4"]) await expect(getAllFavMedia({ id })).resolves.toEqual([]);
  expect(get).toHaveBeenCalledTimes(4);
});
