import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { addToast, Spinner } from "@heroui/react";

import type { FavFolderCreatedList, FavFolderCreatedListResponse } from "@/service/fav-folder-created-list";

import { CollectionType } from "@/common/constants/collection";
import VirtualGridPageList from "@/components/virtual-grid-page-list";
import { apiRequest } from "@/service/request";

import GridCard from "../grid-card";

interface Props {
  getScrollElement: () => HTMLElement | null;
}

type FolderCard = Pick<FavFolderCreatedList, "id" | "title" | "cover" | "ctime" | "media_count">;

/** 收藏夹 */
const Favorites = ({ getScrollElement }: Props) => {
  const { id } = useParams();
  const navigate = useNavigate();

  const [list, setList] = useState<FolderCard[]>([]);
  const [total, setTotal] = useState(0);
  const [initialLoading, setInitialLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<AbortController | null>(null);
  const page = useRef(1);
  const hasMore = list.length < total;

  const fetchPage = useCallback(
    async (pn: number) => {
      if (!id || request.current) return;
      const controller = new AbortController();
      request.current = controller;
      const setLoading = pn === 1 ? setInitialLoading : setLoadingMore;
      setLoading(true);
      try {
        const res = await apiRequest.get<FavFolderCreatedListResponse>("/x/v3/fav/folder/created/list", {
          params: { up_mid: Number(id), ps: 20, pn },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const rows = (res?.data?.list ?? []).map(({ id, title, cover, ctime, media_count }) => ({
          id,
          title,
          cover,
          ctime,
          media_count,
        }));
        setList(prev => (pn === 1 ? rows : [...prev, ...rows]));
        setTotal(res?.data?.count ?? 0);
        page.current = pn;
      } catch {
        if (!controller.signal.aborted) addToast({ title: pn === 1 ? "加载失败" : "加载更多失败", color: "danger" });
      } finally {
        if (request.current === controller) {
          request.current = null;
          setLoading(false);
        }
      }
    },
    [id],
  );

  const loadMore = useCallback(() => {
    if (!loadingMore && hasMore) void fetchPage(page.current + 1);
  }, [loadingMore, hasMore, fetchPage]);

  useEffect(() => {
    void fetchPage(1);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [fetchPage]);

  if (initialLoading) {
    return (
      <div className="flex h-[280px] items-center justify-center">
        <Spinner label="加载中" />
      </div>
    );
  }

  return (
    <VirtualGridPageList
      items={list}
      loading={loadingMore}
      hasMore={hasMore}
      onLoadMore={loadMore}
      getScrollElement={getScrollElement}
      itemKey="id"
      renderItem={item => (
        <GridCard
          type={CollectionType.Favorite}
          title={item.title}
          cover={item.cover}
          createTime={item.ctime}
          mediaCount={item.media_count}
          onPress={() => navigate(`/collection/${item.id}?type=${CollectionType.Favorite}`)}
        />
      )}
    />
  );
};

export default Favorites;
