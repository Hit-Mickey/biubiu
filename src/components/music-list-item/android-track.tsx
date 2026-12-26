import type { ReactNode } from "react";

import { RiMusic2Line, RiPlayCircleLine } from "@remixicon/react";
import clsx from "classnames";

import { formatNumber } from "@/common/utils/number";
import { formatDuration } from "@/common/utils/time";
import { trackPressProps } from "@/common/utils/track-press";
import Image from "@/components/image";

interface Props {
  title: ReactNode;
  artist?: string;
  cover?: string;
  artwork?: ReactNode;
  badge?: string;
  views?: number;
  duration?: number | string;
  current?: boolean;
  compact?: boolean;
  leading?: ReactNode;
  onPlay?: VoidFunction;
  children: ReactNode;
}

// These heights match the virtual list estimates. Keep the action buttons outside the play target.
export default function AndroidTrack({
  title,
  artist,
  cover,
  artwork,
  badge,
  views,
  duration,
  current,
  compact,
  leading,
  onPlay,
  children,
}: Props) {
  const time = typeof duration === "number" ? formatDuration(duration) : duration;
  return (
    <div
      className={clsx("phone-track flex items-center", compact ? "h-9" : "h-16")}
      aria-current={current || undefined}
    >
      {leading}
      <div {...trackPressProps(onPlay)} className="flex h-full min-w-0 flex-1 items-center gap-3 text-left">
        {!compact && artwork}
        {!compact && !artwork && !leading && (
          <Image
            removeWrapper
            src={cover}
            alt=""
            width={44}
            height={44}
            className="bg-primary/10 text-primary size-11 shrink-0 rounded-[9px] border-0"
            params="240w_240h_1c.avif"
            emptyPlaceholder={<RiMusic2Line size={21} />}
          />
        )}
        <div className={clsx("flex min-w-0 flex-1", compact ? "items-center gap-2" : "flex-col gap-0.5")}>
          <div className={clsx("truncate font-medium", compact ? "flex-1 text-sm" : "text-[15px] leading-[22px]")}>
            {title}
          </div>
          <div className="phone-track-meta flex min-w-0 items-center gap-2 text-xs leading-[18px] whitespace-nowrap">
            {!compact && badge && (
              <span className="bg-primary/10 text-primary rounded px-1 text-[10px] leading-[15px] font-semibold uppercase">
                {badge}
              </span>
            )}
            {!compact && artist && <span className="truncate">{artist}</span>}
            {views != null && (
              <span className="inline-flex shrink-0 items-center gap-1 tabular-nums" aria-label="播放量">
                <RiPlayCircleLine size={13} />
                {formatNumber(views)}
              </span>
            )}
            {time && (
              <span className="shrink-0 tabular-nums" aria-label="时长">
                {time}
              </span>
            )}
          </div>
        </div>
      </div>
      {children}
    </div>
  );
}
