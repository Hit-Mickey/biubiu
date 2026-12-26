import { useCallback, useEffect, useRef } from "react";
import { useParams } from "react-router";

import { addToast, useDisclosure } from "@heroui/react";
import { useRequest } from "ahooks";
import { delay } from "es-toolkit/promise";

import type { FavFolderInfoResponse } from "@/service/fav-folder-info";

import { CollectionType } from "@/common/constants/collection";
import { getAllFavMedia } from "@/common/utils/fav";
import { openBiliVideoLink } from "@/common/utils/url";
import FavoritesEditModal from "@/components/favorites-edit-modal";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import { postFavFolderFav } from "@/service/fav-folder-fav";
import { postFavFolderUnfav } from "@/service/fav-folder-unfav";
import { postFavResourceBatchDel } from "@/service/fav-resource-batch-del";
import { postFavResourceClean } from "@/service/fav-resource-clean";
import { apiRequest } from "@/service/request";
import { useFavFolderItems, type FavFolderItem } from "@/store/fav-folder-items";
import { useFavoritesStore } from "@/store/favorite";
import { useModalStore } from "@/store/modal";
import { useMusicFavStore } from "@/store/music-fav";
import { isSame, usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import Header from "../header";
import Operations from "../operation";
import FavoriteGridList from "./grid-list";
import FavoriteList from "./list";

/** 收藏夹详情 TODO:加上创建的视频合集 */
const Favorites = () => {
  const { id = "" } = useParams();
  return <FavoriteFolder key={id} favFolderId={id} />;
};

const FavoriteFolder = ({ favFolderId }: { favFolderId: string }) => {
  const user = useUser(state => state.user);
  const addCollectedFavorite = useFavoritesStore(state => state.addCollectedFavorite);
  const rmCollectedFavorite = useFavoritesStore(state => state.rmCollectedFavorite);
  const displayMode = useSettings(state => state.displayMode);

  const playList = usePlayList(state => state.playList);
  const addToPlayList = usePlayList(state => state.addList);

  const {
    items,
    order,
    hasMore,
    loading: listLoading,
    loadMore: handleLoadMore,
    removeItem: handleRemoveItem,
    changeOrder: handleOrderChange,
    search: handleKeywordSearch,
    reload,
  } = useFavFolderItems(favFolderId);

  const lifetime = useRef<AbortController | null>(null);
  const allMedia = useRef<ReturnType<typeof getAllFavMedia> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      lifetime.current = null;
      allMedia.current = null;
    };
  }, []);

  const scrollRef = useRef<ScrollRefObject>(null);

  const { isOpen: isEditOpen, onOpen: onEditOpen, onOpenChange: onEditChange } = useDisclosure();

  const {
    loading,
    data: favInfo,
    refresh: refreshInfo,
    mutate: mutateInfo,
  } = useRequest(
    async () => {
      const signal = lifetime.current?.signal;
      if (!signal) return;
      const res = await apiRequest.get<FavFolderInfoResponse>("/x/v3/fav/folder/info", {
        params: { media_id: favFolderId },
        signal,
      });
      if (!signal.aborted) return res?.data;
    },
    {
      ready: Boolean(favFolderId),
      onSuccess: newData => {
        if (newData?.id) {
          useFavoritesStore.getState().modifyCreatedFavorite({
            id: newData.id,
            cover: newData.cover,
            title: newData.title,
          });
        }
      },
    },
  );

  const isFavorite = favInfo?.fav_state === 1;

  const refreshAfter = useCallback(
    async (ms: number) => {
      const signal = lifetime.current?.signal;
      if (!signal) return;
      await delay(ms, { signal }).catch(() => undefined);
      if (!signal.aborted) refreshInfo();
    },
    [refreshInfo],
  );

  const handleItemPress = useCallback((item: FavFolderItem) => {
    usePlayList.getState().play({
      type: item.type === 2 ? "mv" : "audio",
      bvid: item.type === 2 ? item.bvid : undefined,
      sid: item.type === 12 ? item.id : undefined,
      title: item.title,
      cover: item.cover,
      playCount: item.playCount,
      ownerName: item.ownerName,
      ownerMid: item.ownerMid,
    });
  }, []);

  const handleAllMedia = async (action: "play" | "add") => {
    if (!favFolderId) {
      addToast({ title: "收藏夹 ID 无效", color: "danger" });
      return;
    }
    if (!favInfo?.media_count) {
      addToast({ title: "收藏夹为空", color: "warning" });
      return;
    }

    const signal = lifetime.current?.signal;
    if (!signal) return;
    try {
      // Share only the in-progress read for this folder. Each action still runs independently.
      const request = (allMedia.current ??= getAllFavMedia({ id: favFolderId, signal }).finally(() => {
        if (!signal.aborted) allMedia.current = null;
      }));
      const medias = await request;
      if (signal.aborted) return;
      if (!medias.length) {
        addToast({ title: "无法获取收藏夹全部歌曲", color: "danger" });
      } else if (action === "play") {
        playList(medias);
      } else {
        addToPlayList(medias);
        addToast({ title: `已添加 ${medias.length} 首到播放列表`, color: "success" });
      }
    } catch {
      if (!signal.aborted) addToast({ title: "获取收藏夹全部歌曲失败", color: "danger" });
    }
  };

  const toggleFavorite = async () => {
    if (isFavorite) {
      // 取消收藏
      const res = await postFavFolderUnfav({
        media_id: Number(favFolderId),
        platform: "web",
      });

      if (res.code === 0) {
        rmCollectedFavorite(Number(favFolderId));
        await refreshAfter(500);
      }
    } else {
      // 收藏
      const res = await postFavFolderFav({
        media_id: Number(favFolderId),
        platform: "web",
      });

      if (res.code === 0) {
        addCollectedFavorite({
          id: favInfo?.id as number,
          title: favInfo?.title || "未命名收藏夹",
          cover: favInfo?.cover,
          type: CollectionType.Favorite,
          mid: favInfo?.upper?.mid,
        });
        await refreshAfter(500);
      }
    }
  };

  const clearInvalid = async () => {
    const res = await postFavResourceClean({
      media_id: Number(favFolderId),
    });

    if (res.code === 0 && lifetime.current) {
      await reload();
    }
  };

  const isCreatedBySelf = Boolean(favInfo?.upper) && Boolean(user?.mid) && user?.mid === favInfo?.upper?.mid;

  const handleMenuAction = useCallback(
    async (key: string, item: FavFolderItem) => {
      switch (key) {
        case "favorite":
          useModalStore.getState().onOpenFavSelectModal({
            rid: item.id,
            type: item.type,
            title: item.title,
            onSuccess: selectedIds => {
              if (isCreatedBySelf && !selectedIds.includes(Number(favFolderId))) {
                handleRemoveItem(item.id);
              }
            },
          });
          break;
        case "cancelFavorite":
          useModalStore.getState().onOpenConfirmModal({
            title: `确认取消收藏${item.title}？`,
            onConfirm: async () => {
              if (!favFolderId) return false;

              const res = await postFavResourceBatchDel({
                resources: `${item.id}:${item.type}`,
                media_id: favFolderId,
                platform: "web",
              });

              if (res.code === 0) {
                handleRemoveItem(item.id);
                // 当前正在播放的歌曲
                if (
                  isSame(
                    {
                      type: item.type === 2 ? "mv" : "audio",
                      bvid: item.bvid,
                      sid: item.type === 12 ? item.id : undefined,
                    },
                    usePlayList.getState().getPlayItem(),
                  )
                ) {
                  await useMusicFavStore.getState().refreshIsFav();
                }

                await refreshAfter(1000);
              } else {
                addToast({ title: res.message, color: "danger" });
              }

              return res.code === 0;
            },
          });
          break;
        case "play-next":
          usePlayList.getState().addToNext({
            type: item.type === 2 ? "mv" : "audio",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            sid: item.id,
            playCount: item.playCount,
            ownerName: item.ownerName,
            ownerMid: item.ownerMid,
          });
          break;
        case "add-to-playlist":
          usePlayList.getState().addList([
            {
              type: item.type === 2 ? "mv" : "audio",
              title: item.title,
              cover: item.cover,
              bvid: item.bvid,
              sid: item.id,
              playCount: item.playCount,
              ownerName: item.ownerName,
              ownerMid: item.ownerMid,
            },
          ]);
          break;
        case "download-audio":
          await window.electron.addMediaDownloadTask({
            outputFileType: "audio",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            sid: item.type === 12 ? item.id : undefined,
          });
          addToast({
            title: "已添加下载任务",
            color: "success",
          });
          break;
        case "download-video":
          await window.electron.addMediaDownloadTask({
            outputFileType: "video",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
          });
          addToast({
            title: "已添加下载任务",
            color: "success",
          });
          break;
        case "bililink":
          openBiliVideoLink({
            type: item.type === 2 ? "mv" : "audio",
            bvid: item.bvid,
            sid: item.type === 12 ? item.id : undefined,
          });
          break;
        default:
          break;
      }
    },
    [favFolderId, isCreatedBySelf, handleRemoveItem, refreshAfter],
  );

  return (
    <ScrollContainer enableBackToTop ref={scrollRef} resetOnChange={favFolderId} className="h-full w-full px-4 pb-6">
      <Header
        loading={loading}
        type={CollectionType.Favorite}
        cover={favInfo?.cover}
        attr={favInfo?.attr}
        title={favInfo?.title}
        desc={favInfo?.intro}
        upMid={favInfo?.upper?.mid}
        mediaCount={favInfo?.media_count}
        onEdit={isCreatedBySelf ? onEditOpen : undefined}
      />
      <Operations
        loading={loading}
        type={CollectionType.Favorite}
        order={order}
        onOrderChange={handleOrderChange}
        onKeywordSearch={handleKeywordSearch}
        orderOptions={[
          { key: "mtime", label: "最近收藏" },
          { key: "view", label: "最多播放" },
          { key: "pubtime", label: "最近投稿" },
        ]}
        mediaCount={favInfo?.media_count}
        attr={favInfo?.attr}
        isFavorite={isFavorite}
        isCreatedBySelf={isCreatedBySelf}
        onToggleFavorite={toggleFavorite}
        onPlayAll={() => handleAllMedia("play")}
        onAddToPlayList={() => handleAllMedia("add")}
        onClearInvalid={clearInvalid}
      />

      {displayMode === "card" ? (
        <FavoriteGridList
          items={items}
          hasMore={hasMore}
          loading={listLoading}
          getScrollElement={() => (scrollRef.current?.osInstance()?.elements().viewport as HTMLElement | null) ?? null}
          onLoadMore={handleLoadMore}
          isCreatedBySelf={isCreatedBySelf}
          onMenuAction={handleMenuAction}
          onItemPress={handleItemPress}
        />
      ) : (
        <FavoriteList
          items={items}
          hasMore={hasMore}
          loading={listLoading}
          onLoadMore={handleLoadMore}
          getScrollElement={() => (scrollRef.current?.osInstance()?.elements().viewport as HTMLElement | null) ?? null}
          isCreatedBySelf={isCreatedBySelf}
          onMenuAction={handleMenuAction}
          onItemPress={handleItemPress}
        />
      )}
      <FavoritesEditModal
        mid={Number(favFolderId)}
        isOpen={isEditOpen}
        onOpenChange={onEditChange}
        onSuccess={info => {
          mutateInfo(info);
          useFavoritesStore.getState().modifyCreatedFavorite({
            id: info.id,
            cover: info.cover,
            title: info.title,
          });
        }}
      />
    </ScrollContainer>
  );
};

export default Favorites;
