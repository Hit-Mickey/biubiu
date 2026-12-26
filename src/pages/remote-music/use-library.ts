import { useEffect, useRef } from "react";

import { useRequest } from "ahooks";

import type { WebDavLibrary, WebDavTagsUpdate } from "@shared/webdav";

interface LibraryView extends WebDavLibrary {
  selectedId?: string;
}

// Merge only into the exact scan that produced the patch. Removed/hidden
// tracks must never reappear when a background tag reader finishes.
export function applyTagUpdates(view: LibraryView, updates: WebDavTagsUpdate[]): LibraryView {
  const index = view.lists.findIndex(list => list.id === view.selectedId);
  const list = view.lists[index];
  if (!list) return view;
  const relevant = updates.filter(update => update.listId === list.id && update.syncedAt === list.syncedAt);
  if (!relevant.length) return view;
  const changes = new Map<string, WebDavTagsUpdate["tracks"][number]>();
  for (const update of relevant) {
    for (const track of update.tracks) changes.set(track.id, track);
  }
  let tracks;
  for (let i = 0; i < list.tracks.length && changes.size; i++) {
    const id = list.tracks[i].id;
    const updated = changes.get(id);
    if (!updated) continue;
    tracks ??= list.tracks.slice();
    tracks[i] = updated;
    changes.delete(id);
  }
  if (!tracks) return view;
  const lists = view.lists.slice();
  lists[index] = { ...list, tracks };
  return { ...view, lists };
}

export function useRemoteLibrary() {
  const pending = useRef<WebDavTagsUpdate[] | null>(null);
  const { data, error, run, refresh, mutate } = useRequest(async (id = ""): Promise<LibraryView> => {
    // A patch can arrive after the native snapshot was taken but before it
    // reaches the WebView. Keep just those in-flight updates for this read.
    const updates: WebDavTagsUpdate[] = [];
    pending.current = updates;
    try {
      const snapshot = await window.electron.getWebDavLibrary(id);
      const selectedId = snapshot.lists.find(list => list.id === id)?.id ?? snapshot.lists[0]?.id;
      return applyTagUpdates({ ...snapshot, selectedId }, updates);
    } finally {
      if (pending.current === updates) pending.current = null;
    }
  });
  useEffect(() => {
    const stopChanges = window.electron.onWebDavChange(() => refresh());
    const stopTags = window.electron.onWebDavTags(update => {
      pending.current?.push(update);
      mutate(view => view && applyTagUpdates(view, [update]));
    });
    return () => {
      stopChanges();
      stopTags();
    };
  }, [refresh, mutate]);
  return { data, error, refresh, selectList: run };
}
