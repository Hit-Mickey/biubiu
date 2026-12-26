import type { PersistStorage, StorageValue } from "zustand/middleware";

import { webDavMediaUrl } from "@shared/webdav";

import type { PersistedPlayList, PlayData } from "./play-list";

// A replacer avoids allocating a second array of tracks just for JSON.stringify.
function queueField(this: PlayData, key: string, value: unknown) {
  if (key === "videoUrl") return undefined;
  if (this.source === "webdav" && this.webDavListId && this.id) {
    if (key === "audioUrl") return undefined;
    if (key === "cover" && value === webDavMediaUrl("cover", this.webDavListId, this.id)) return true;
  }
  return value;
}

function restoreQueueItem(value: unknown): value is PlayData {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.title !== "string" || (item.type !== "audio" && item.type !== "mv"))
    return false;
  if (item.source === "webdav" && typeof item.webDavListId === "string" && item.webDavListId && item.id) {
    item.audioUrl = webDavMediaUrl("audio", item.webDavListId, item.id);
    if (item.cover === true) item.cover = webDavMediaUrl("cover", item.webDavListId, item.id);
  }
  return true;
}

function readQueue(raw: string | null): PlayData[] {
  if (!raw) return [];
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) return [];
  // Reuse the parsed array unless a malformed record actually needs removing.
  return list.every(restoreQueueItem) ? list : list.filter(restoreQueueItem);
}

export function createPlayListStorage(): PersistStorage<PersistedPlayList, void> | undefined {
  let storage: Storage;
  try {
    storage = localStorage;
  } catch {
    return;
  }
  let savedList: PlayData[] | undefined;
  let savedControls: string | undefined;

  function save(name: string, value: StorageValue<PersistedPlayList>, legacy?: string) {
    const { list, ...state } = value.state;
    const controls = JSON.stringify({ state, version: value.version });
    if (list !== savedList) {
      const key = `${name}-queue`;
      const tracks = JSON.stringify(list, queueField);
      try {
        storage.setItem(key, tracks);
      } catch (error) {
        // A large legacy queue can fit once but not twice. Free its space only
        // for this migration and restore the original on a failed second write.
        if (!legacy || !(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
        storage.setItem(name, controls);
        try {
          storage.setItem(key, tracks);
          savedControls = controls;
        } catch (retryError) {
          storage.setItem(name, legacy);
          throw retryError;
        }
      }
      savedList = list;
    }
    if (savedControls !== controls) {
      storage.setItem(name, controls);
      savedControls = controls;
    }
  }

  return {
    getItem(name) {
      savedList = undefined;
      savedControls = undefined;
      const raw = storage.getItem(name);
      if (!raw) return null;
      const value = JSON.parse(raw) as StorageValue<PersistedPlayList>;
      if (Array.isArray(value.state.list)) {
        // An imported v0 record always takes precedence over a previous split queue.
        if (!value.version) {
          try {
            save(name, value, raw);
          } catch {
            // Keep the inline queue readable even if storage is currently full.
          }
        }
      } else {
        savedList = value.state.list = readQueue(storage.getItem(`${name}-queue`));
        savedControls = raw;
      }
      return value;
    },
    setItem: save,
    removeItem(name) {
      savedList = undefined;
      savedControls = undefined;
      storage.removeItem(name);
      storage.removeItem(`${name}-queue`);
    },
  };
}
