import type { WebDavList, WebDavTrack } from "@shared/webdav";

import { webDavMediaUrl } from "@shared/webdav";

import type { PlayData } from "./play-list";

export function webDavPlayItem(listId: string, track: WebDavTrack): PlayData {
  return {
    id: track.id,
    source: "webdav",
    type: "audio",
    webDavListId: listId,
    title: track.title,
    ownerName: track.artist,
    duration: track.duration,
    isLossless: track.lossless,
    audioUrl: webDavMediaUrl("audio", listId, track.id),
    cover: track.hasCover ? webDavMediaUrl("cover", listId, track.id) : undefined,
  };
}

interface Queue {
  list: PlayData[];
  playId?: string;
  nextId?: string;
}

function normalizeTag(value?: string) {
  return value?.normalize("NFKC").toLowerCase().replace(/\s+/g, "") ?? "";
}

// WebDAV IDs include the remote path. Only restore a missing ID when the
// recording and its place in this list can both be identified unambiguously.
export function reconcileWebDavQueue(
  queue: Queue,
  lists: readonly Pick<WebDavList, "id" | "tracks">[],
): Queue | undefined {
  const byList = new Map<string, Map<string, PlayData>>();
  for (const item of queue.list) {
    if (item.source !== "webdav" || !item.webDavListId) continue;
    const group = byList.get(item.webDavListId) ?? new Map<string, PlayData>();
    group.set(item.id, item);
    byList.set(item.webDavListId, group);
  }

  const replacements = new Map<PlayData, PlayData>();
  const duplicates = new Set<PlayData>();
  for (const { id, tracks } of lists) {
    const queued = byList.get(id);
    if (!queued || !tracks.length) continue;
    const missing = new Map(queued);
    for (const track of tracks) {
      missing.delete(track.id);
      if (!missing.size) break;
    }
    if (!missing.size) continue;

    const titles = new Set(Array.from(missing.values(), item => normalizeTag(item.title)));
    const byTitle = new Map<string, WebDavTrack[]>();
    for (const track of tracks) {
      if (!track.duration || track.duration <= 0) continue;
      const title = normalizeTag(track.title);
      if (!title || !titles.has(title)) continue;
      const group = byTitle.get(title);
      if (group) group.push(track);
      else byTitle.set(title, [track]);
    }

    const claims = new Map<WebDavTrack, PlayData | null>();
    for (const item of missing.values()) {
      const duration = item.duration;
      if (!duration || duration <= 0) continue;
      const artist = normalizeTag(item.ownerName);
      const candidates = byTitle
        .get(normalizeTag(item.title))
        ?.filter(
          track =>
            track.duration &&
            Math.abs(track.duration - duration) <= 0.5 &&
            (!artist || normalizeTag(track.artist) === artist),
        );
      if (!candidates?.length) continue;
      const unqueued = candidates.filter(track => !queued.has(track.id));
      const matches = unqueued.length ? unqueued : candidates;
      if (matches.length !== 1) continue;
      const [candidate] = matches;
      // Only fold an already queued copy with a matching artist and near-identical duration.
      if (
        queued.has(candidate.id) &&
        (!artist || !candidate.duration || Math.abs(candidate.duration - duration) > 0.05)
      )
        continue;
      claims.set(candidate, claims.has(candidate) ? null : item);
    }
    for (const [track, item] of claims) {
      if (!item) continue;
      replacements.set(item, webDavPlayItem(id, track));
      if (queued.has(track.id)) duplicates.add(item);
    }
  }

  if (!replacements.size) return;
  let { playId, nextId } = queue;
  // A user may already have re-added the recording with its new ID. Keep
  // that entry in place and redirect current/next selection to it.
  const list: PlayData[] = [];
  for (const item of queue.list) {
    const replacement = replacements.get(item);
    if (replacement) {
      if (item.id === queue.playId) playId = replacement.id;
      if (item.id === queue.nextId) nextId = replacement.id;
    }
    if (!duplicates.has(item)) list.push(replacement ?? item);
  }
  return {
    list,
    playId,
    nextId: nextId === playId ? undefined : nextId,
  };
}
