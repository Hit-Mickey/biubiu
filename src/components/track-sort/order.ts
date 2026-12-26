import type { WebDavTrack } from "@shared/webdav";

export const sortFields = [
  { key: "default", name: "默认顺序" },
  { key: "filename", name: "文件名" },
  { key: "title", name: "标题" },
  { key: "artist", name: "歌手" },
  { key: "album", name: "专辑" },
  { key: "createdAt", name: "文件创建时间" },
  { key: "modifiedAt", name: "文件更新时间" },
  { key: "size", name: "文件大小" },
  { key: "duration", name: "时长" },
] as const;

type SortKey = (typeof sortFields)[number]["key"];
export interface SortOrder {
  key: SortKey;
  descending: boolean;
}
export const defaultSort: SortOrder = { key: "default", descending: false };
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function sortTracks<T extends Pick<WebDavTrack, Exclude<SortKey, "default">>>(
  tracks: T[],
  { key, descending }: SortOrder,
) {
  if (key === "default") return tracks;
  return tracks.toSorted((first, second) => {
    const a = first[key];
    const b = second[key];
    if (a == null || a === "" || b == null || b === "")
      return Number(a == null || a === "") - Number(b == null || b === "");
    const order = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
    return descending ? -order : order;
  });
}
