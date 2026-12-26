import { useCallback, useEffect, useRef, useState } from "react";

import { addToast } from "@heroui/react";

import type { FavMedia, FavResourceListRequestParams, FavResourceListResponse } from "@/service/fav-resource";

import { apiRequest } from "@/service/request";

function toFolderItem(item: FavMedia) {
  return {
    id: item.id,
    type: item.type,
    bvid: item.bvid,
    title: item.title,
    cover: item.cover,
    duration: item.duration,
    favTime: item.fav_time,
    playCount: item.cnt_info?.play,
    ownerMid: item.upper?.mid,
    ownerName: item.upper?.name,
  };
}

export type FavFolderItem = ReturnType<typeof toFolderItem>;

// Rows belong to one mounted folder. No app-wide cache or cross-folder mutations.
export function useFavFolderItems(id: string) {
  const [items, setItems] = useState<FavFolderItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [order, setOrder] = useState("mtime");
  const query = useRef({ keyword: "", order: "mtime", page: 1 });
  const request = useRef<AbortController | null>(null);

  const loadPage = useCallback(
    async (page: number) => {
      if (!id || (page > 1 && request.current)) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      const params: FavResourceListRequestParams = {
        media_id: id,
        ps: 20,
        pn: page,
        platform: "web",
        keyword: query.current.keyword || undefined,
        order: query.current.order,
        tid: 0,
        type: 0,
      };
      setLoading(true);
      try {
        const res = await apiRequest.get<FavResourceListResponse>("/x/v3/fav/resource/list", { params, signal });
        if (signal.aborted) return;
        setHasMore(res?.data?.has_more ?? false);
        if (!res?.data) return;
        const rows = (res.data.medias ?? []).map(toFolderItem);
        query.current.page = page;
        setItems(prev => (page === 1 ? rows : [...prev, ...rows]));
      } catch (error) {
        if (signal.aborted) return;
        addToast({ title: error instanceof Error ? error.message : "获取收藏夹内容失败", color: "danger" });
        setHasMore(false);
      } finally {
        if (request.current === controller) {
          request.current = null;
          setLoading(false);
        }
      }
    },
    [id],
  );

  useEffect(() => {
    void loadPage(1);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [loadPage]);

  const removeItem = useCallback((id: number) => setItems(prev => prev.filter(item => item.id !== id)), []);
  const loadMore = useCallback(() => {
    if (hasMore && !loading) void loadPage(query.current.page + 1);
  }, [hasMore, loading, loadPage]);
  const changeOrder = useCallback(
    (value: string) => {
      query.current.order = value;
      setOrder(value);
      void loadPage(1);
    },
    [loadPage],
  );
  const search = useCallback(
    (value = "") => {
      query.current.keyword = value;
      void loadPage(1);
    },
    [loadPage],
  );
  return { items, hasMore, loading, order, loadMore, changeOrder, search, removeItem, reload: () => loadPage(1) };
}
