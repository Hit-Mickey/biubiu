import { Semaphore } from "es-toolkit/promise";

import { getFavResourceIds, type FavResourceIdsResponse } from "@/service/fav-resource";
import { getFavResourceInfos, type FavResourceInfo, type FavResourceInfosResponse } from "@/service/fav-resource-infos";
import { apiRequest } from "@/service/request";

/** 是否个人私密收藏夹 */
export const isPrivateFav = (attr: number) => {
  return (attr & 1) === 1;
};

/** 是否默认收藏夹 */
export const isDefaultFav = (attr?: number) => {
  if (attr === undefined || attr === null) return false;
  return ((attr >> 1) & 1) === 0;
};

const concurrency = 4;
const slots = new Semaphore(concurrency);

// Sidebar and page actions share capacity, but each caller owns its cancellation signal.
async function withSlot<T>(signal: AbortSignal | undefined, run: () => Promise<T>) {
  signal?.throwIfAborted();
  const request = slots.acquire().then(async () => {
    try {
      signal?.throwIfAborted();
      return await run();
    } finally {
      slots.release();
    }
  });
  if (!signal) return request;

  // Release the caller's accumulated results even while waiting behind another folder.
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function resourceBatches(id: string, signal?: AbortSignal) {
  const params = { media_id: Number(id), platform: "web" };
  const res = await withSlot(signal, () =>
    signal
      ? apiRequest.get<FavResourceIdsResponse>("/x/v3/fav/resource/ids", { params, signal })
      : getFavResourceIds(params),
  );
  signal?.throwIfAborted();
  if (res.code !== 0 || !res.data) return [];

  // Only the request strings survive this step, not the full ID response.
  const batches: string[] = [];
  const batch: string[] = [];
  for (const item of res.data) {
    if (item.type !== 2 && item.type !== 12) continue;
    batch.push(`${item.id}:${item.type}`);
    if (batch.length === 50) {
      batches.push(batch.join(","));
      batch.length = 0;
    }
  }
  if (batch.length) batches.push(batch.join(","));
  return batches;
}

type PlayableFavorite = {
  title: string;
  cover: string;
  ownerMid: number;
  playCount: number;
  ownerName: string;
} & ({ type: "mv"; bvid: string; sid?: undefined } | { type: "audio"; sid: number; bvid?: undefined });

function toMedia(item: FavResourceInfo): PlayableFavorite {
  const fields = {
    title: item.title,
    cover: item.cover,
    ownerMid: item.upper?.mid,
    playCount: item.cnt_info?.play,
    ownerName: item.upper?.name,
  };
  return item.type === 2
    ? { type: "mv", bvid: item.bvid || item.bv_id, ...fields }
    : { type: "audio", sid: item.id, ...fields };
}

async function readBatch(resources: string, signal?: AbortSignal) {
  const params = { resources, platform: "web" };
  const res = await withSlot(signal, () =>
    signal
      ? apiRequest.get<FavResourceInfosResponse>("/x/v3/fav/resource/infos", { params, signal })
      : getFavResourceInfos(params),
  );
  signal?.throwIfAborted();
  if (res.code !== 0 || !res.data) return [];
  return res.data.filter(item => (item.type === 2 || item.type === 12) && item.attr === 0).map(toMedia);
}

export async function getAllFavMedia({
  id,
  signal,
}: {
  id: string;
  signal?: AbortSignal;
}): Promise<PlayableFavorite[]> {
  const batches = await resourceBatches(id, signal);
  const results: PlayableFavorite[][] = [];
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      signal?.throwIfAborted();
      const index = next++;
      const resources = batches[index];
      batches[index] = "";
      try {
        results[index] = await readBatch(resources, signal);
      } catch {
        // As before, skip individual failed batches, but never play a cancelled partial result.
        signal?.throwIfAborted();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
  signal?.throwIfAborted();
  return results.flat();
}
