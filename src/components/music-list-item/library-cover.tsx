import { memo } from "react";

import { libraryThumbnailUrl } from "@/bridge/media-url";

interface Props {
  title: string;
  id?: string;
  listId?: string;
  revision?: number | string;
  size?: number;
}

// Virtual lists also mount rows off screen. Do not start WebDAV probes for those rows.
let observer: IntersectionObserver | undefined;
function observeArtwork(image: HTMLImageElement | null) {
  if (!image?.dataset.src) return;
  if (typeof IntersectionObserver === "undefined") {
    image.src = image.dataset.src;
    return;
  }
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const target = entry.target as HTMLImageElement;
      observer?.unobserve(target);
      if (target.isConnected && target.dataset.src) target.src = target.dataset.src;
    }
  });
  observer.observe(image);
  return () => observer?.unobserve(image);
}

// Keep the fallback in the same fixed-size box, so loading a cover cannot move
// a row or its touch target. An image belongs to one URL even when a row is reused.
const LibraryCover = memo(function LibraryCover({ title, id, listId, revision, size = 44 }: Props) {
  const src = id && libraryThumbnailUrl(id, listId, revision);
  const letter = title.match(/[\p{L}\p{N}]/u)?.[0] ?? "·";
  return (
    <span
      className="library-cover bg-primary/10 text-primary relative grid shrink-0 place-items-center overflow-hidden font-semibold select-none"
      aria-hidden="true"
      style={{ width: size, height: size, borderRadius: size / 5, fontSize: size * 0.42 }}
    >
      {letter.toUpperCase()}
      {src && (
        <img
          key={src}
          ref={observeArtwork}
          data-src={src}
          alt=""
          decoding="async"
          fetchPriority="low"
          draggable={false}
          className="bg-content1 invisible absolute inset-0 size-full object-cover"
          onLoad={event => {
            event.currentTarget.classList.remove("invisible");
          }}
        />
      )}
    </span>
  );
});

export default LibraryCover;
