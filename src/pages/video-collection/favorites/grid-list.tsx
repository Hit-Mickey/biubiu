import React, { useCallback } from "react";

import type { FavFolderItem } from "@/store/fav-folder-items";

import MusicCard from "@/components/music-card";
import VirtualGridPageList from "@/components/virtual-grid-page-list";

import { getContextMenus } from "./menu";

interface FavoriteGridListProps {
  items: FavFolderItem[];
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  getScrollElement: () => HTMLElement | null;
  isCreatedBySelf: boolean;
  onMenuAction: (key: string, item: FavFolderItem) => void;
  onItemPress: (item: FavFolderItem) => void;
}

const FavoriteGridList: React.FC<FavoriteGridListProps> = ({
  items,
  hasMore,
  loading,
  onLoadMore,
  getScrollElement,
  isCreatedBySelf,
  onMenuAction,
  onItemPress,
}) => {
  const renderGridItem = useCallback(
    (item: FavFolderItem) => {
      const canPlay = [2, 12].includes(item.type);

      return (
        <MusicCard
          bvid={item.type === 2 ? item.bvid : undefined}
          sid={item.type === 12 ? item.id : undefined}
          key={item.id}
          title={item.title}
          cover={item.cover}
          playCount={item.playCount}
          duration={item.duration}
          ownerName={item.ownerName}
          ownerMid={item.ownerMid}
          time={item.favTime}
          menus={getContextMenus({
            isCreatedBySelf,
            type: item.type,
          })}
          onMenuAction={key => {
            onMenuAction(key, item);
          }}
          onPress={canPlay ? () => onItemPress(item) : undefined}
        />
      );
    },
    [isCreatedBySelf, onItemPress, onMenuAction],
  );

  return (
    <VirtualGridPageList
      items={items}
      hasMore={hasMore}
      loading={loading}
      itemKey="id"
      renderItem={renderGridItem}
      getScrollElement={getScrollElement}
      onLoadMore={onLoadMore}
    />
  );
};

export default FavoriteGridList;
