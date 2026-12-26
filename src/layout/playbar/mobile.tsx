import { RiMusic2Line } from "@remixicon/react";

import Image from "@/components/image";
import MusicPlayControl from "@/components/music-play-control";
import { usePlayerSwipe } from "@/components/music-play-control/use-player-swipe";
import MusicPlayProgress from "@/components/music-play-progress";
import OpenPlaylistDrawerButton from "@/components/open-playlist-drawer-button";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

export default function PhonePlaybar() {
  const track = usePlayList(s => s.getPlayItem());
  const open = useModalStore(s => s.openFullScreenPlayer);
  const gestures = usePlayerSwipe("mini", open);
  const artist =
    track?.ownerName || (track?.source === "local" ? "本地音乐" : track?.source === "webdav" ? "WebDAV" : "B 站");

  return (
    <div className="phone-playbar bg-background flex h-16 items-center gap-1 pr-2 pl-4">
      {track && <MusicPlayProgress className="phone-progress" trackClassName="h-0.5" />}
      <button
        type="button"
        className="flex h-full min-w-0 flex-1 touch-none items-center gap-3 text-left select-none"
        data-id="full-screen-player-open"
        aria-label={track ? "展开播放页" : "暂无歌曲"}
        disabled={!track}
        {...gestures}
      >
        <Image
          removeWrapper
          src={track?.pageCover || track?.cover}
          coverEdge={window.devicePixelRatio > 2 ? 256 : 128}
          width={44}
          height={44}
          alt=""
          params="240w_240h_1c.avif"
          className="bg-primary/10 text-primary size-11 shrink-0 rounded-[9px] border-0"
          emptyPlaceholder={<RiMusic2Line size={21} />}
        />
        <span className="min-w-0">
          <span className="block truncate text-[15px] leading-6 font-medium">
            {track?.pageTitle || track?.title || "暂无歌曲"}
          </span>
          {track && <span className="text-foreground/60 block truncate text-xs leading-[18px]">{artist}</span>}
        </span>
      </button>
      <MusicPlayControl variant="mini" />
      <OpenPlaylistDrawerButton />
    </div>
  );
}
