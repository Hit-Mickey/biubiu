import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { addToast, Button, Select, SelectItem, Spinner } from "@heroui/react";
import { RiAddLine, RiDeleteBinLine, RiEditLine, RiPlayFill, RiPlayListAddLine } from "@remixicon/react";
import { useRequest } from "ahooks";

import { detectPlatform } from "@/bridge/env";
import Empty from "@/components/empty";
import IconButton from "@/components/icon-button";
import LocatePlayingButton from "@/components/locate-playing-button";
import AndroidTrack from "@/components/music-list-item/android-track";
import LibraryCover from "@/components/music-list-item/library-cover";
import { MobileTrackMenu } from "@/components/music-list-item/operation";
import { useLibraryTools } from "@/components/music-list-item/use-library-tools";
import { type ScrollRefObject } from "@/components/scroll-container";
import { VirtualList } from "@/components/virtual-list";
import {
  addPlaylistItems,
  deletePlaylist,
  onDesktopPlaylistsChange,
  readPlaylistPage,
  removePlaylistTrack,
  savePlaylist,
  type Playlist,
} from "@/store/desktop-playlists";
import {
  compactPlayData,
  findPlayingTrackIndex,
  resolvePlaylistTracks,
  trackKey,
  type PlaylistTrack,
} from "@/store/desktop-playlists/tracks";
import { useModalStore } from "@/store/modal";
import { usePlayList, type PlayItem } from "@/store/play-list";
import { useUser } from "@/store/user";

import PlaylistEditor from "./playlist-editor";

const RowHeight = detectPlatform() === "android" ? 64 : 44;
const ExternalImport = lazy(() => import("./external-import"));
const FavoriteSync = lazy(() => import("./favorite-sync"));
const notifyError = (e: unknown) =>
  addToast({ title: e instanceof Error ? e.message : "歌单操作失败", color: "danger" });
const queueKey = (item: PlayItem) => {
  const track = compactPlayData(item);
  return track && trackKey(track);
};

export default function DesktopPlaylistsPage() {
  const { android, showTools, toggle } = useLibraryTools("创建、导入与管理歌单");
  const [id, setId] = useState<string>();
  const scrollRef = useRef<ScrollRefObject | null>(null);
  const { data, error, refresh } = useRequest(() => readPlaylistPage(id), { refreshDeps: [id] });
  useEffect(() => onDesktopPlaylistsChange(refresh), [refresh]);
  const list = data?.selected;
  const [editor, setEditor] = useState<{ kind: Playlist["kind"]; list?: Playlist }>();
  const [sync, setSync] = useState(false);
  const [external, setExternal] = useState(false);
  const [resolving, setResolving] = useState(false);
  const openConfirm = useModalStore(s => s.onOpenConfirmModal);
  const queueSize = usePlayList(s => s.list.length);
  const currentPlayItem = usePlayList(s => s.getPlayItem());
  const mid = useUser(s => (s.user?.isLogin ? s.user.mid : undefined));

  const activeTrackIndex = useMemo(
    () => currentPlayItem && data?.tracks && findPlayingTrackIndex(data.tracks, currentPlayItem),
    [currentPlayItem, data?.tracks],
  );

  const addQueue = async (all: boolean) => {
    if (!list) return;
    const player = usePlayList.getState();
    const current = player.getPlayItem();
    const items = all ? player.list : current ? [current] : [];
    if (!items.length) return;
    try {
      const { added, skipped } = await addPlaylistItems(list.id, items);
      addToast({
        title: `已加入 ${added} 首${skipped ? `，跳过 ${skipped} 首不可识别曲目` : added === 0 ? "（曲目已在歌单中）" : ""}`,
        color: added ? "success" : "default",
      });
    } catch (e) {
      notifyError(e);
    }
  };

  const send = async (tracks: PlaylistTrack[], action: "queue" | "play-all" | "play-one") => {
    if (resolving || !tracks.length) return;
    setResolving(true);
    try {
      const items = await resolvePlaylistTracks(tracks);
      const missing = tracks.length - items.length;
      if (missing) addToast({ title: `有 ${missing} 首本地歌曲未在已配置目录中找到，已跳过`, color: "warning" });
      if (!items.length) return;
      const player = usePlayList.getState();
      if (action === "play-all") await player.playList(items);
      else {
        const before = player.list.length;
        player.addList(items, queueKey);
        const next = usePlayList.getState();
        if (action === "queue") addToast({ title: `已加入播放队列 ${next.list.length - before} 首`, color: "success" });
        else {
          const key = trackKey(tracks[0]);
          const row = next.list.find(t => queueKey(t) === key);
          if (row && row.id !== next.playId) await next.playListItem(row.id);
          else if (row && row.id === player.playId && player.getAudio().paused) player.togglePlay();
        }
      }
    } catch (e) {
      notifyError(e);
    } finally {
      setResolving(false);
    }
  };

  const removeList = () => {
    if (!list) return;
    openConfirm({
      title: `删除歌单「${list.name}」？`,
      description: "只移除本地歌单及对它的引用，不会删除文件或修改 B 站收藏夹。",
      type: "warning",
      confirmText: "删除歌单",
      onConfirm: async () => {
        try {
          await deletePlaylist(list.id);
          setId(undefined);
          return true;
        } catch (e) {
          notifyError(e);
          return false;
        }
      },
    });
  };

  const importItems = async (title: string, items: PlayItem[]) => {
    const newId = await savePlaylist({ name: title.trim().slice(0, 80) || "导入的歌单", items });
    setId(newId);
    setExternal(false);
    addToast({ title: "已导入为本地歌单", color: "success" });
  };

  return (
    <section aria-label="我的歌单" className="personal-library flex h-full min-h-0 flex-col px-4">
      {(!list || showTools) && (
        <header className="library-title flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2">
          <h1 className="page-heading font-medium">我的歌单</h1>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="flat"
              startContent={<RiAddLine size={16} />}
              isDisabled={!data}
              onPress={() => setEditor({ kind: "normal" })}
            >
              新建歌单
            </Button>
            <Button size="sm" variant="flat" isDisabled={!data} onPress={() => setEditor({ kind: "dynamic" })}>
              新建动态歌单
            </Button>
            <Button size="sm" variant="flat" isDisabled={!data} onPress={() => setExternal(true)}>
              导入外部歌单
            </Button>
          </div>
        </header>
      )}
      {error ? (
        <div className="m-auto text-center" role="alert">
          <p className="mb-2 text-sm">歌单读取失败：{error.message}</p>
          <Button size="sm" variant="flat" onPress={refresh}>
            重试
          </Button>
        </div>
      ) : !data ? (
        <Spinner className="m-auto" label="读取歌单" />
      ) : !list ? (
        <Empty title="还没有本地歌单。新建一个歌单，从播放队列添加歌曲。" />
      ) : (
        <>
          <div className="playlist-source flex shrink-0 flex-wrap items-center gap-2 pt-3 pb-2">
            <Select
              size="sm"
              className="w-52"
              aria-label="选择歌单"
              disallowEmptySelection
              selectedKeys={[list.id]}
              onChange={e => e.target.value && setId(e.target.value)}
              items={data.catalog}
            >
              {p => (
                <SelectItem key={p.id} textValue={p.name}>
                  {p.name}
                  {p.kind === "dynamic" && " · 动态"}
                </SelectItem>
              )}
            </Select>
            {showTools && (
              <IconButton
                tooltip="编辑歌单"
                aria-label="编辑歌单"
                variant="flat"
                onPress={() => setEditor({ kind: list.kind, list })}
              >
                <RiEditLine size={17} />
              </IconButton>
            )}
            {showTools && (
              <IconButton tooltip="删除歌单" aria-label="删除歌单" variant="flat" onPress={removeList}>
                <RiDeleteBinLine size={17} />
              </IconButton>
            )}
            <span className="text-default-500 text-xs">
              {list.kind === "normal" ? "普通歌单" : `动态歌单 · ${list.sourceIds.length} 个来源`} ·{" "}
              {data.tracks.length} 首
            </span>
            {toggle}
            {showTools && list.kind === "normal" && (
              <Button size="sm" variant="light" onPress={() => setSync(true)}>
                {list.favorite ? `同步收藏夹：${list.favorite.title}` : "关联 B 站收藏夹"}
              </Button>
            )}
          </div>
          <div className="library-play flex shrink-0 flex-wrap items-center gap-2 py-2">
            <Button
              size="sm"
              color="primary"
              className="dark:text-black"
              startContent={<RiPlayFill size={17} />}
              isDisabled={!data.tracks.length || resolving}
              onPress={() => send(data.tracks, "play-all")}
            >
              播放全部
            </Button>
            <IconButton
              aria-label="全部加入播放队列"
              tooltip="全部加入播放队列"
              variant="flat"
              isDisabled={!data.tracks.length || resolving}
              onPress={() => send(data.tracks, "queue")}
            >
              <RiPlayListAddLine size={17} />
            </IconButton>
            <LocatePlayingButton
              currentIndex={activeTrackIndex}
              missingMessage="未在当前歌单中找到正在播放的歌曲"
              scrollRef={scrollRef}
              rowHeight={RowHeight}
            />
            {showTools &&
              (list.kind === "normal" ? (
                <>
                  <Button size="sm" variant="flat" isDisabled={!queueSize} onPress={() => addQueue(false)}>
                    加入当前曲目
                  </Button>
                  <Button size="sm" variant="flat" isDisabled={!queueSize} onPress={() => addQueue(true)}>
                    从播放队列加曲（{queueSize}）
                  </Button>
                </>
              ) : (
                <span className="text-default-500 text-xs">按来源顺序实时合并；请在来源歌单中增减曲目。</span>
              ))}
          </div>
          <VirtualList
            key={list.id}
            scrollRef={scrollRef}
            className="min-h-0 flex-1"
            itemHeight={RowHeight}
            data={data.tracks}
            empty={
              <Empty
                title={
                  list.kind === "normal"
                    ? "歌单为空，可从播放队列或收藏夹添加曲目。"
                    : "暂无歌曲，编辑歌单可选择普通歌单作为来源。"
                }
              />
            }
            renderItem={(track, row) => {
              const title =
                track.type === "mv" && track.pageTitle ? `${track.title} · ${track.pageTitle}` : track.title;
              const source = track.source === "local" ? "本地" : track.source === "webdav" ? "WebDAV" : "B 站";
              const artwork = (
                <LibraryCover
                  id={track.source ? track.id : undefined}
                  listId={track.source === "webdav" ? track.webDavListId : undefined}
                  title={title}
                  size={android ? 44 : 32}
                />
              );
              if (android)
                return (
                  <AndroidTrack
                    title={title}
                    artwork={artwork}
                    artist={source}
                    views={track.source ? undefined : track.playCount}
                    current={row.index === activeTrackIndex}
                    onPlay={() => send([track], "play-one")}
                  >
                    <MobileTrackMenu
                      owner={track.source ? undefined : track}
                      items={[
                        { key: "queue", label: "加入播放队列", icon: <RiPlayListAddLine size={16} /> },
                        ...(list.kind === "normal"
                          ? [
                              {
                                key: "remove",
                                label: "从歌单移除",
                                color: "danger" as const,
                                icon: <RiDeleteBinLine size={16} />,
                              },
                            ]
                          : []),
                      ]}
                      onAction={key => {
                        if (key === "queue") void send([track], "queue");
                        if (key === "remove") void removePlaylistTrack(list.id, trackKey(track)).catch(notifyError);
                      }}
                    />
                  </AndroidTrack>
                );
              return (
                <div
                  aria-current={row.index === activeTrackIndex || undefined}
                  className="hover:bg-content2 aria-[current=true]:bg-primary/15 aria-[current=true]:text-primary flex h-11 items-center gap-3 rounded-md px-2 text-sm"
                >
                  <span className="text-default-400 w-7 text-right text-xs">{row.index + 1}</span>
                  {artwork}
                  <span className="min-w-0 flex-1 truncate" title={track.title}>
                    {title}
                  </span>
                  <span className="text-default-500 text-xs">{source}</span>
                  <IconButton
                    aria-label={`播放 ${track.title}`}
                    tooltip="播放"
                    isDisabled={resolving}
                    onPress={() => send([track], "play-one")}
                  >
                    <RiPlayFill size={16} />
                  </IconButton>
                  <IconButton
                    aria-label={`入队 ${track.title}`}
                    tooltip="加入播放队列"
                    isDisabled={resolving}
                    onPress={() => send([track], "queue")}
                  >
                    <RiPlayListAddLine size={16} />
                  </IconButton>
                  {list.kind === "normal" && (
                    <IconButton
                      aria-label={`移除 ${track.title}`}
                      tooltip="仅从本歌单移除"
                      onPress={() => removePlaylistTrack(list.id, trackKey(track)).catch(notifyError)}
                    >
                      <RiDeleteBinLine size={16} />
                    </IconButton>
                  )}
                </div>
              );
            }}
          />
        </>
      )}
      {editor && data && (
        <PlaylistEditor
          {...editor}
          catalog={data.catalog}
          onClose={() => setEditor(undefined)}
          onSaved={newId => {
            setId(newId);
            setEditor(undefined);
          }}
        />
      )}
      {sync && list?.kind === "normal" && data && (
        <Suspense fallback={<Spinner label="打开收藏夹" />}>
          <FavoriteSync
            key={`${list.id}:${mid}`}
            list={list}
            local={data.tracks}
            mid={mid}
            onClose={() => setSync(false)}
          />
        </Suspense>
      )}
      {external && (
        <Suspense fallback={<Spinner label="打开外部歌单导入" />}>
          <ExternalImport onClose={() => setExternal(false)} onImport={importItems} />
        </Suspense>
      )}
    </section>
  );
}
