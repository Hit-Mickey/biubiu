import { useState } from "react";

import { Image as HeroImage, type ImageProps } from "@heroui/react";
import { RiFileImageLine } from "@remixicon/react";
import { twMerge } from "tailwind-merge";

import { resolveMediaUrl } from "@/bridge/media-url";
import { formatUrlProtocol } from "@/common/utils/url";

interface Props extends ImageProps {
  params?: string;
  coverEdge?: 128 | 256;
  emptyPlaceholder?: React.ReactNode;
}

const Image = ({ params, width, height, src, className, emptyPlaceholder, coverEdge, ...rest }: Props) => {
  const [failedSrc, setFailedSrc] = useState<string>();
  const formatSrc = formatUrlProtocol(src);
  const finalSrc =
    params && formatSrc && formatSrc.includes("/bfs/") && !formatSrc.includes("@")
      ? `${formatSrc}@${params}`
      : formatSrc;
  const resolvedSrc = resolveMediaUrl(finalSrc, coverEdge);

  if (!src || failedSrc === src) {
    return (
      <div
        className={twMerge("border-content2 flex h-full items-center justify-center rounded-md border", className)}
        style={{ width, height }}
      >
        {emptyPlaceholder || <RiFileImageLine size="40%" className="text-default-500" />}
      </div>
    );
  }

  return (
    <HeroImage
      width={width}
      height={height}
      src={resolvedSrc}
      referrerPolicy="no-referrer"
      onError={() => {
        setFailedSrc(src);
      }}
      className={twMerge("object-cover", className)}
      {...rest}
    />
  );
};

export default Image;
