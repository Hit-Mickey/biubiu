import { memo, useState } from "react";

import Image from "@/components/image";

interface Props {
  src?: string;
  alt?: string;
  className?: string;
}

// HeroUI 会用独立的 Image 预加载，缓冲行在进入视口前只保留封面位置。
const DownloadThumbnail = memo(function DownloadThumbnail({ src, alt, className }: Props) {
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  const [useOriginal, setUseOriginal] = useState(false);

  if (src && !visible) {
    return (
      <div
        className="size-12 flex-none"
        ref={element => {
          if (!element) return;
          const observer = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) setVisible(true);
          });
          observer.observe(element);
          return () => observer.disconnect();
        }}
      />
    );
  }

  const resize = !useOriginal && src?.includes("/bfs/") && !/[@?#]/.test(src);
  return (
    <Image
      radius="md"
      width={48}
      height={48}
      src={src}
      alt={alt}
      decoding="async"
      className={className}
      {...(resize && { params: "144w_144h_1c.avif", onError: () => setUseOriginal(true) })}
    />
  );
});

export default DownloadThumbnail;
