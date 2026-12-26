import React from "react";

import { RiPauseCircleFill, RiPlayCircleFill, RiSkipBackFill, RiSkipForwardFill } from "@remixicon/react";

import IconButton from "@/components/icon-button";
import { usePlayList } from "@/store/play-list";

const MusicPlayControl = () => {
  const prev = usePlayList(state => state.prev);
  const next = usePlayList(state => state.next);
  const list = usePlayList(state => state.list);
  const togglePlay = usePlayList(state => state.togglePlay);
  const isPlaying = usePlayList(state => state.isPlaying);
  const loading = usePlayList(state => state.isWebDavLoading);

  const isEmptyPlayList = list.length === 0;
  const isSingle = list.length === 1;

  return (
    <div className="transport-controls flex items-center justify-center space-x-6">
      <IconButton aria-label="上一首" radius="md" onPress={prev} isDisabled={isEmptyPlayList || isSingle}>
        <RiSkipBackFill size={22} />
      </IconButton>
      <IconButton
        aria-label={loading ? "正在加载远程歌曲" : isPlaying ? "暂停" : "播放"}
        isDisabled={isEmptyPlayList || loading}
        isLoading={loading}
        radius="full"
        onPress={togglePlay}
        className="text-primary size-12 min-w-12"
      >
        {loading ? null : isPlaying ? <RiPauseCircleFill size={48} /> : <RiPlayCircleFill size={48} />}
      </IconButton>
      <IconButton aria-label="下一首" radius="md" onPress={next} isDisabled={isEmptyPlayList || isSingle}>
        <RiSkipForwardFill size={22} />
      </IconButton>
    </div>
  );
};

export default MusicPlayControl;
