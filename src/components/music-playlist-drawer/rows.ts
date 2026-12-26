import type { PlayData } from "@/store/play-list";

/** Keep the first part of each Bilibili video and keep library IDs scoped to their source. */
export function drawerRows(list: PlayData[]) {
  const seen = {
    local: new Set<string>(),
    webdav: new Set<string>(),
    mv: new Set<string>(),
    audio: new Set<string>(),
  };
  let rows: PlayData[] | undefined;
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    const library = item.source === "local" || item.source === "webdav" ? item.source : undefined;
    const ids = seen[library ?? (item.type === "mv" ? "mv" : "audio")];
    const id = String(library ? item.id : item.type === "mv" ? item.bvid : item.sid);
    if (ids.has(id)) {
      // Allocate a second array only if the drawer actually has to hide duplicates.
      rows ??= list.slice(0, index);
    } else {
      ids.add(id);
      rows?.push(item);
    }
  }
  return rows ?? list;
}
