import { useEffect, useState, type CSSProperties } from "react";
import { useNavigate } from "react-router";

import { Drawer, DrawerContent, Popover, PopoverContent, PopoverTrigger } from "@heroui/react";
import {
  RiArrowDownSLine,
  RiDiscLine,
  RiFileMusicLine,
  RiImageLine,
  RiMore2Fill,
  RiSettings3Line,
} from "@remixicon/react";
import { readableColor } from "color2k";

import type { TrackLyrics } from "@/components/lyrics/use-track-lyrics";

import { resolveMediaUrl } from "@/bridge/media-url";
import { resolvePrimaryColor } from "@/common/constants/theme";
import { hexToHsl, isHex } from "@/common/utils/color";
import { usePhoneDrawer } from "@/common/utils/phone-drawer";
import { formatUrlProtocol, openBiliVideoLink } from "@/common/utils/url";
import { userProfileOptions } from "@/common/utils/user-profile";
import AudioWaveform from "@/components/audio-waveform";
import IconButton from "@/components/icon-button";
import Image from "@/components/image";
import Lyrics from "@/components/lyrics";
import MusicFavButton from "@/components/music-fav-button";
import MusicPlayControl from "@/components/music-play-control";
import { usePlayerSwipe } from "@/components/music-play-control/use-player-swipe";
import MusicPlayMode from "@/components/music-play-mode";
import MusicPlayProgress from "@/components/music-play-progress";
import MusicRate from "@/components/music-rate";
import MusicThumb from "@/components/music-thumb";
import MusicVolume from "@/components/music-volume";
import OpenPlaylistDrawerButton from "@/components/open-playlist-drawer-button";
import PlaybackLinesButton from "@/components/playback-lines-button";
import SleepTimer from "@/components/sleep-timer";
import { useTheme } from "@/components/theme/use-theme";
import PageListDrawer from "@/layout/playbar/left/page-list";
import { CurrentDownload } from "@/layout/playbar/right";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useModalStore } from "@/store/modal";
import { isBilibiliSource, usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import GlassBackground from "./background";
import { useGlassmorphism } from "./glassmorphism";
import FullScreenPlayerSettingsPanel from "./settings-panel";

import "./mobile.css";

function PhonePlayer({ lyrics }: { lyrics: TrackLyrics }) {
  const track = usePlayList(s => s.getPlayItem());
  const close = useModalStore(s => s.closeFullScreenPlayer);
  const loggedIn = useUser(s => s.user?.isLogin);
  const { showCover, showLyrics, showBlurredBackground, showSpectrum, spectrumColor, backgroundColor, lyricsColor } =
    useFullScreenPlayerSettings();
  const [focusLyrics, setFocusLyrics] = useState(false);
  const [actions, setActions] = useState(false);
  const navigate = useNavigate();
  const toggleLyrics = () => setFocusLyrics(value => !value);
  const gestures = usePlayerSwipe("cover", showLyrics ? toggleLyrics : undefined);
  const { theme } = useTheme();
  const primary = useSettings(s => s.primaryColor);
  const cover = formatUrlProtocol(track?.pageCover || track?.cover);
  const { covers, fallback, transitionMs, glow } = useGlassmorphism(
    resolveMediaUrl(cover),
    resolvePrimaryColor(theme, primary),
    showBlurredBackground,
  );
  useEffect(() => {
    if (!track) close();
  }, [track, close]);
  if (!track) return null;

  const bili = isBilibiliSource(track.source);
  const expanded = showLyrics && (focusLyrics || !showCover);
  const artwork = showCover && !expanded;
  const title = track.pageTitle || track.title;
  const author =
    track.ownerName || (track.source === "local" ? "本地音乐" : track.source === "webdav" ? "WebDAV" : "B 站");
  const customBackground = !showBlurredBackground && backgroundColor && isHex(backgroundColor);
  const style = {
    "--cover-color": `${glow.r} ${glow.g} ${glow.b}`,
    ...(customBackground && {
      backgroundColor,
      "--heroui-foreground": hexToHsl(readableColor(backgroundColor)),
    }),
  } as CSSProperties;

  return (
    <div className="phone-player text-foreground relative isolate h-full overflow-hidden" style={style}>
      {showBlurredBackground && (
        <div aria-hidden className="phone-ambience">
          <GlassBackground {...covers} fallback={fallback} transitionMs={transitionMs} />
        </div>
      )}
      <header className="phone-player-heading flex min-w-0 items-center">
        <IconButton aria-label="收起播放页" onPress={close}>
          <RiArrowDownSLine size={28} />
        </IconButton>
        <div className="min-w-0 flex-1 px-2">
          <h2 className="truncate text-xl leading-7 font-bold">{title}</h2>
          <div className="mt-0.5 flex items-center gap-2 text-sm">
            <span className="truncate opacity-65">{author}</span>
            {(track.isLossless || track.isDolby) && (
              <span className="shrink-0 rounded border border-current px-1 text-[10px] opacity-60">
                {track.isDolby ? "杜比" : "无损"}
              </span>
            )}
          </div>
        </div>
        {showLyrics && showCover && (
          <IconButton aria-label={expanded ? "显示封面" : "展开歌词"} onPress={toggleLyrics}>
            {expanded ? <RiImageLine size={21} /> : <RiFileMusicLine size={21} />}
          </IconButton>
        )}
        <Popover data-full-player-settings-overlay placement="bottom-end">
          <PopoverTrigger>
            <IconButton aria-label="播放页设置">
              <RiSettings3Line size={21} />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent className="full-player-settings-popover p-4">
            <FullScreenPlayerSettingsPanel />
          </PopoverContent>
        </Popover>
      </header>

      <div className="phone-player-body">
        {artwork && (
          <button
            type="button"
            aria-label={showLyrics ? "点封面查看完整歌词" : "歌曲封面"}
            className="phone-cover touch-none select-none"
            {...gestures}
          >
            <Image
              removeWrapper
              className="pointer-events-none size-full rounded-none border-0"
              src={cover}
              alt=""
              draggable={false}
              emptyPlaceholder={<RiDiscLine size="45%" className="opacity-70" />}
            />
          </button>
        )}
        {showLyrics && (
          <div className="phone-lyrics" data-expanded={expanded}>
            <Lyrics
              key={track.id}
              item={track}
              lyrics={lyrics}
              mobile
              color={!customBackground && lyricsColor?.toLowerCase() === "#ffffff" ? "inherit" : lyricsColor}
              showControls={expanded}
            />
          </div>
        )}
      </div>

      <div className="phone-player-footer">
        {showSpectrum && <AudioWaveform width={360} height={24} barCount={60} barColor={spectrumColor} />}
        <MusicPlayProgress className="phone-seek" />
        <div className="phone-transport grid grid-cols-[1fr_auto_1fr] items-center">
          <div>{bili && loggedIn && <MusicFavButton />}</div>
          <MusicPlayControl variant="player" />
          <div className="flex justify-end">
            {bili && (
              <Popover placement="top-end" isOpen={actions} onOpenChange={setActions}>
                <PopoverTrigger>
                  <IconButton aria-label="歌曲操作">
                    <RiMore2Fill size={22} />
                  </IconButton>
                </PopoverTrigger>
                <PopoverContent className="w-48 items-stretch p-2" aria-label="歌曲操作">
                  <div className="flex items-center justify-evenly">
                    {loggedIn && <MusicThumb />}
                    {track.hasMultiPart && <PageListDrawer />}
                    <CurrentDownload />
                  </div>
                  {Boolean(track.ownerMid) && (
                    <button
                      type="button"
                      className="h-11 text-sm"
                      onClick={() => {
                        close();
                        navigate(`/user/${track.ownerMid}`, userProfileOptions(track.ownerMid, track.ownerName));
                      }}
                    >
                      查看 UP 主主页
                    </button>
                  )}
                  <button
                    type="button"
                    className="h-11 text-sm"
                    onClick={() => {
                      setActions(false);
                      openBiliVideoLink(track);
                    }}
                  >
                    在 B 站打开
                  </button>
                </PopoverContent>
              </Popover>
            )}
          </div>
        </div>
        <div className="phone-player-tools flex items-center justify-between">
          <MusicPlayMode />
          <SleepTimer />
          <PlaybackLinesButton />
          <MusicVolume />
          <MusicRate />
          <OpenPlaylistDrawerButton />
        </div>
      </div>
    </div>
  );
}

export default function MobilePlayer({ lyrics }: { lyrics: TrackLyrics }) {
  const isOpen = useModalStore(s => s.isFullScreenPlayerOpen);
  const close = useModalStore(s => s.closeFullScreenPlayer);
  const drawerMotion = usePhoneDrawer("bottom");
  return (
    <Drawer
      {...drawerMotion}
      isOpen={isOpen}
      onClose={close}
      placement="bottom"
      size="full"
      radius="none"
      isDismissable={false}
      hideCloseButton
    >
      <DrawerContent aria-label="正在播放" className="full-player bg-background overflow-hidden">
        <PhonePlayer lyrics={lyrics} />
      </DrawerContent>
    </Drawer>
  );
}
