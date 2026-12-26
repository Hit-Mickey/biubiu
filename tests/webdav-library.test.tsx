import { act } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, expect, it, vi } from "vitest";

import type { WebDavLibrary, WebDavTagsUpdate, WebDavTrack } from "@shared/webdav";

import { applyTagUpdates, useRemoteLibrary } from "@/pages/remote-music/use-library";

function track(id: string, title = id): WebDavTrack {
  return { id, title, filename: id + ".flac", format: "flac", folder: "", hasCover: false };
}

function library(selectedId: string) {
  return {
    selectedId,
    lists: ["a", "b"].map(id => ({
      id,
      name: id,
      syncedAt: 50,
      url: "https://example.org",
      username: "",
      directory: "/",
      includeSubdirectories: false,
      lazyMetadata: false,
      removeRemoteFiles: false,
      hasPassword: false,
      isSyncing: false,
      tracks: id === selectedId ? [track("1"), track("2")] : [],
    })),
    preferences: { cacheAudio: false, debugLog: false },
  };
}

afterEach(() => vi.unstubAllGlobals());

it("patches the selected WebDAV scan without re-adding removed tracks or replacing unaffected rows", () => {
  const snapshot = library("a");
  const patch = { listId: "a", syncedAt: 50, tracks: [track("1", "tagged"), track("hidden")] };
  expect(
    applyTagUpdates(snapshot, [
      { ...patch, listId: "b" },
      { ...patch, syncedAt: 49 },
    ]),
  ).toBe(snapshot);
  const updated = applyTagUpdates(snapshot, [patch]);
  expect(updated.lists[0].tracks).toHaveLength(2);
  expect(updated.lists[0].tracks[0].title).toBe("tagged");
  expect(updated.lists[0].tracks[1]).toBe(snapshot.lists[0].tracks[1]);
  expect(updated.lists[1]).toBe(snapshot.lists[1]);
  expect(snapshot.lists[0].tracks[0].title).toBe("1");
});

it("retains tag events during a list switch and does not read the whole library for metadata changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const second = Promise.withResolvers<WebDavLibrary>();
  const getWebDavLibrary = vi.fn(async (id: string) => (id === "b" ? second.promise : library("a")));
  let tags!: (update: WebDavTagsUpdate) => void;
  let change!: (ids: string[]) => void;
  const off = vi.fn();
  vi.stubGlobal("electron", {
    getWebDavLibrary,
    onWebDavTags(cb: typeof tags) {
      tags = cb;
      return off;
    },
    onWebDavChange(cb: typeof change) {
      change = cb;
      return off;
    },
  });
  let view!: ReturnType<typeof useRemoteLibrary>;
  function Library() {
    view = useRemoteLibrary();
    return null;
  }
  try {
    await act(async () => root.render(<Library />));
    expect(getWebDavLibrary).toHaveBeenCalledWith("");
    await act(async () => view.selectList("b"));
    await act(async () => {
      tags({ listId: "b", syncedAt: 50, tracks: [track("1", "during read")] });
      second.resolve(library("b"));
    });
    expect(view.data?.lists[1].tracks[0].title).toBe("during read");
    await act(async () => tags({ listId: "b", syncedAt: 50, tracks: [track("2", "after read")] }));
    expect(view.data?.lists[1].tracks[1].title).toBe("after read");
    expect(getWebDavLibrary).toHaveBeenCalledTimes(2);
    await act(async () => change(["removed"]));
    expect(getWebDavLibrary).toHaveBeenLastCalledWith("b");
    expect(getWebDavLibrary).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
  }
  expect(off).toHaveBeenCalledTimes(2);
});
