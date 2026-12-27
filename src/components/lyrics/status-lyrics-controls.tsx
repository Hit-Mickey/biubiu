import { Link } from "react-router";

import { Switch } from "@heroui/react";
import { RiArrowRightSLine } from "@remixicon/react";

import { useModalStore } from "@/store/modal";
import { useStatusLyrics } from "@/store/status-lyrics";

export function StatusLyricsSwitch() {
  const enabled = useStatusLyrics(s => s.enabled);
  const requesting = useStatusLyrics(s => s.requesting);
  const toggle = useStatusLyrics(s => s.toggle);
  return (
    <Switch
      aria-label="悬浮窗状态栏歌词"
      classNames={{ wrapper: "m-0" }}
      disableAnimation
      isSelected={enabled}
      isDisabled={requesting}
      onValueChange={toggle}
    />
  );
}

export function StatusLyricsLink({ player = false }: { player?: boolean }) {
  const enabled = useStatusLyrics(s => s.enabled);
  return (
    <div className="flex w-full min-w-0 items-center gap-3">
      <Link
        to="/settings/status-lyrics"
        className="flex min-h-9 min-w-0 flex-1 items-center gap-1"
        onClick={() => {
          if (player) useModalStore.getState().closeFullScreenPlayer();
        }}
      >
        <span className={player ? "text-medium" : "text-medium flex-1 font-medium"}>悬浮窗状态栏歌词</span>
        {!player && <span className="text-default-500 shrink-0 text-sm">{enabled ? "已开启" : "已关闭"}</span>}
        <RiArrowRightSLine className="text-default-500 shrink-0" size={18} />
      </Link>
      {player && <StatusLyricsSwitch />}
    </div>
  );
}
