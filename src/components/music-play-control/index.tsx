import React from "react";

import {
  RiPauseCircleFill,
  RiPlayCircleFill,
  RiPauseFill,
  RiPlayFill,
  RiSkipBackFill,
  RiSkipForwardFill,
} from "@remixicon/react";

import IconButton from "@/components/icon-button";
import { usePlayList } from "@/store/play-list";

const MusicPlayControl = ({ variant }: { variant?: "mini" | "player" }) => {
  const prev = usePlayList(state => state.prev);
  const next = usePlayList(state => state.next);
  const count = usePlayList(state => state.list.length);
  const togglePlay = usePlayList(state => state.togglePlay);
  const isPlaying = usePlayList(state => state.isPlaying);
  const loading = usePlayList(state => state.isWebDavLoading);

  const Play = variant ? RiPlayFill : RiPlayCircleFill;
  const Pause = variant ? RiPauseFill : RiPauseCircleFill;
  const size = variant === "mini" ? 30 : 48;

  return (
    <div className="transport-controls flex items-center justify-center space-x-6">
      {variant !== "mini" && (
        <IconButton aria-label="上一首" radius="md" onPress={prev} isDisabled={count < 2}>
          <RiSkipBackFill size={variant ? 29 : 22} />
        </IconButton>
      )}
      <IconButton
        aria-label={loading ? "正在加载远程歌曲" : isPlaying ? "暂停" : "播放"}
        isDisabled={!count || loading}
        isLoading={loading}
        radius="full"
        onPress={togglePlay}
        className={variant ? "size-12" : "text-primary size-12 min-w-12"}
      >
        {loading ? null : isPlaying ? <Pause size={size} /> : <Play size={size} />}
      </IconButton>
      {variant !== "mini" && (
        <IconButton aria-label="下一首" radius="md" onPress={next} isDisabled={count < 2}>
          <RiSkipForwardFill size={variant ? 29 : 22} />
        </IconButton>
      )}
    </div>
  );
};

export default MusicPlayControl;
