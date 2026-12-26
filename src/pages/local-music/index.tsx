import { useEffect, useMemo, useRef, useState } from "react";

import { addToast, Button, Input, Select, SelectItem } from "@heroui/react";
import {
  RiDeleteBinLine,
  RiFolderAddLine,
  RiPlayFill,
  RiPlayListAddLine,
  RiRefreshLine,
  RiSearchLine,
} from "@remixicon/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useLatest, useLocalStorageState } from "ahooks";

import { detectPlatform } from "@/bridge/env";
import { useDirectoryLabels } from "@/common/hooks/use-directory-labels";
import { localMediaUrl } from "@/common/utils/local-media-url";
import Empty from "@/components/empty";
import IconButton from "@/components/icon-button";
import LocatePlayingButton from "@/components/locate-playing-button";
import { useLibraryTools } from "@/components/music-list-item/use-library-tools";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import SearchButton from "@/components/search-button";
import TrackSort from "@/components/track-sort";
import { defaultSort, sortTracks, type SortOrder } from "@/components/track-sort/order";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";

import LocalMusicItemRow from "./item";

const rowHeight = detectPlatform() === "android" ? 64 : 42;

function playItemFromFile(song: LocalMusicItem) {
  return {
    id: song.id,
    source: "local" as const,
    type: "audio" as const,
    title: song.title,
    ownerName: song.artist || undefined,
    duration: song.duration,
    audioUrl: localMediaUrl(song.path),
  };
}

const LocalMusicPage = () => {
  const localDirs = useSettings(s => s.localMusicDirs);
  const directories = useDirectoryLabels(localDirs);
  const latestDirectories = useLatest(directories);
  const updateSettings = useSettings(s => s.update);
  const { onOpenConfirmModal } = useModalStore();
  const [list, setList] = useState<LocalMusicItem[]>([]);
  const [selectedDir, setSelectedDir] = useState<string>("all");
  const [keyword, setKeyword] = useState<string>("");
  const scrollRef = useRef<ScrollRefObject | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const playItem = usePlayList(s => s.getPlayItem());

  const [scanning, setScanning] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const handledRefresh = useRef(0);
  const [orders, setOrders] = useLocalStorageState<Record<string, SortOrder>>("local-music-sort", { defaultValue: {} });
  const order = orders?.[selectedDir] ?? defaultSort;
  const { android, showTools, toggle } = useLibraryTools("管理本地目录", selectedDir !== "all");

  useEffect(() => {
    let active = true;
    const force = refresh !== handledRefresh.current;
    handledRefresh.current = refresh;
    if (!localDirs?.length) {
      setList([]);
      setScanning(false);
      return;
    }
    setScanning(true);
    window.electron
      .scanLocalMusic(localDirs, force)
      .then(({ items, unavailable }) => {
        if (!active) return;
        setList(items);
        if (unavailable.length)
          addToast({
            title: "部分目录无法读取，已保留上次扫描结果",
            description: unavailable
              .map(dir => latestDirectories.current.find(item => item.key === dir)?.path ?? dir)
              .join("、"),
            color: "warning",
          });
      })
      .catch(() => {
        if (active) addToast({ title: "读取本地音乐失败，请检查目录权限", color: "danger" });
      })
      .finally(() => {
        if (active) setScanning(false);
      });
    return () => {
      active = false;
    };
  }, [localDirs, refresh, latestDirectories]);

  const filtered = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return sortTracks(
      list.filter(
        item =>
          (selectedDir === "all" || item.dir === selectedDir) &&
          (!query ||
            [item.title, item.filename, item.artist, item.album].some(text => text?.toLowerCase().includes(query))),
      ),
      order,
    );
  }, [list, selectedDir, keyword, order]);

  const rowVirtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current?.osInstance()?.elements().viewport as HTMLElement | null,
    estimateSize: () => rowHeight,
    overscan: 10,
  });

  const activeTrackIndex = useMemo(() => {
    if (!playItem) return;
    return playItem.source === "local" ? filtered.findIndex(song => song.id === playItem.id) : -1;
  }, [filtered, playItem]);

  const playAll = async () => {
    if (filtered.length) await usePlayList.getState().playList(filtered.map(playItemFromFile));
  };

  const addAllToPlaylist = () => {
    if (!filtered.length) return;
    const items = filtered.map(playItemFromFile);
    usePlayList.getState().addList(items);
    addToast({
      title: `${items.length}首歌曲已添加到播放列表`,
      color: "success",
    });
  };

  const addDirectory = async () => {
    const dir = await window.electron.selectDirectory();
    if (!dir) return;
    const next = Array.from(new Set([...(localDirs || []), dir]));
    updateSettings({ localMusicDirs: next });
    setSelectedDir("all");
  };

  const removeSelectedDirectory = () => {
    if (selectedDir === "all") return;
    onOpenConfirmModal({
      title: "移除目录",
      description: "仅移除列表中的目录，不会删除本地文件",
      onConfirm: async () => {
        const next = (localDirs || []).filter(d => d !== selectedDir);
        updateSettings({ localMusicDirs: next });
        setSelectedDir("all");
        return true;
      },
      confirmText: "移除",
      type: "warning",
    });
  };

  const openFile = async (filePath: string) => {
    await window.electron.showFileInFolder(filePath);
  };

  const playFile = async (song: LocalMusicItem) => {
    await usePlayList.getState().play(playItemFromFile(song));
  };

  const addToNext = (song: LocalMusicItem) => {
    usePlayList.getState().addToNext(playItemFromFile(song));
  };

  const addToPlayList = (song: LocalMusicItem) => {
    usePlayList.getState().addList([playItemFromFile(song)]);

    addToast({
      title: "已添加到播放列表",
      color: "success",
    });
  };

  const deleteFile = (filePath: string) => {
    onOpenConfirmModal({
      title: "删除文件",
      description: "该操作会删除本地文件且不可恢复，请谨慎操作",
      onConfirm: async () => {
        const ok = await window.electron.deleteLocalMusicFile(filePath);
        if (ok) {
          setList(prev => prev.filter(i => i.path !== filePath));
          return true;
        }
        return false;
      },
      confirmText: "删除",
      type: "danger",
    });
  };

  return (
    <ScrollContainer ref={scrollRef} enableBackToTop className="h-full w-full px-4">
      <div className="library-actions library-title mb-2 flex items-center justify-between">
        <h1 className="page-heading flex items-center space-x-1">本地音乐</h1>
        {android && (
          <span className="phone-count">
            <span className="flex gap-1">
              <span className="truncate">{directories.find(dir => dir.key === selectedDir)?.label ?? "全部目录"}</span>
              <span className="shrink-0">· {filtered.length} 首</span>
            </span>
          </span>
        )}
        <div className="flex items-center space-x-1">
          <Button size="sm" variant="flat" startContent={<RiFolderAddLine size={18} />} onPress={addDirectory}>
            添加目录
          </Button>
          {toggle}
        </div>
      </div>
      <div className="library-actions local-tools mb-3 flex items-center justify-between gap-2">
        <div className="library-play flex items-center gap-2">
          {Boolean(filtered.length) && (
            <Button
              color="primary"
              className="dark:text-black"
              startContent={<RiPlayFill size={18} />}
              onPress={playAll}
            >
              播放全部
            </Button>
          )}

          {Boolean(filtered.length) && (
            <IconButton
              size="md"
              variant="flat"
              color="default"
              tooltip="添加到播放列表"
              aria-label="添加到播放列表"
              onPress={addAllToPlaylist}
            >
              <RiPlayListAddLine size={18} />
            </IconButton>
          )}
          {Boolean(list.length) && (
            <LocatePlayingButton
              currentIndex={activeTrackIndex}
              missingMessage={
                keyword.trim() || selectedDir !== "all"
                  ? "当前筛选结果中未找到正在播放的歌曲"
                  : "未在本地音乐中找到正在播放的歌曲"
              }
              scrollRef={scrollRef}
              listRef={listContainerRef}
              rowHeight={rowHeight}
              size="md"
            />
          )}
        </div>
        <div className="library-filters flex flex-wrap items-center justify-end gap-2">
          {android ? (
            <Input
              aria-label="搜索本地歌曲"
              placeholder="搜索歌曲"
              size="sm"
              isClearable
              startContent={<RiSearchLine size={16} />}
              value={keyword}
              onValueChange={setKeyword}
            />
          ) : (
            <SearchButton onSearch={setKeyword} />
          )}
          <TrackSort listSort={order} setSort={next => setOrders(prev => ({ ...prev, [selectedDir]: next }))} />
          {showTools && (
            <div className="library-directories contents">
              <Select
                aria-label="本地音乐目录"
                className="w-[200px] max-w-full"
                disallowEmptySelection
                listboxProps={{
                  color: "primary",
                  hideSelectedIcon: true,
                }}
                items={[{ key: "all", label: "全部目录" }, ...directories]}
                selectedKeys={[selectedDir]}
                onChange={event => {
                  const dir = event.target.value;
                  if (dir === "all" || localDirs?.includes(dir)) setSelectedDir(dir);
                }}
              >
                {item => (
                  <SelectItem
                    key={item.key}
                    textValue={item.label}
                    classNames={android ? { title: "whitespace-normal break-all" } : undefined}
                  >
                    {item.label}
                  </SelectItem>
                )}
              </Select>
              <IconButton
                variant="flat"
                size="md"
                color="default"
                tooltip="刷新"
                aria-label="刷新目录"
                isLoading={scanning}
                isDisabled={scanning || !localDirs?.length}
                onPress={() => setRefresh(n => n + 1)}
              >
                <RiRefreshLine size={18} />
              </IconButton>
              <IconButton
                tooltip="移除当前目录"
                aria-label="移除当前目录"
                size="md"
                variant="flat"
                color="default"
                isDisabled={scanning || selectedDir === "all"}
                onPress={removeSelectedDirectory}
              >
                <RiDeleteBinLine size={18} />
              </IconButton>
            </div>
          )}
        </div>
      </div>
      <div className="text-foreground-500 local-track grid w-full grid-cols-[40px_minmax(0,1fr)_100px_100px_100px_100px_40px] items-center gap-4 rounded-md px-2 py-1 text-xs">
        <div className="text-center">#</div>
        <div>标题</div>
        <div className="text-right">大小</div>
        <div className="text-right">格式</div>
        <div className="text-right">时长</div>
        <div className="text-right">创建时间</div>
        <div className="text-right" />
      </div>
      {filtered.length === 0 ? (
        <Empty />
      ) : (
        <div ref={listContainerRef} className="relative">
          <div
            style={{
              height: rowVirtualizer.getTotalSize(),
              position: "relative",
              width: "100%",
            }}
          >
            {rowVirtualizer.getVirtualItems().map(vItem => {
              const song = filtered[vItem.index];

              return (
                <div
                  key={vItem.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: rowHeight,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                >
                  <LocalMusicItemRow
                    data={song}
                    isPlaying={vItem.index === activeTrackIndex}
                    index={vItem.index + 1}
                    onAddToNext={() => addToNext(song)}
                    onAddToPlayList={() => addToPlayList(song)}
                    onPlay={() => playFile(song)}
                    onOpen={() => openFile(song.path)}
                    onDelete={() => deleteFile(song.path)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </ScrollContainer>
  );
};
export default LocalMusicPage;
