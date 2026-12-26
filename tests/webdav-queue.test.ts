import { describe, expect, test } from "vitest";

import type { WebDavTrack } from "@shared/webdav";

import { reconcileWebDavQueue, webDavPlayItem } from "@/store/webdav-queue";

const track: WebDavTrack = {
  id: "new",
  filename: "song.flac",
  folder: "music",
  title: "Song",
  artist: "Artist",
  format: "flac",
  duration: 123.01,
  hasCover: true,
  lossless: true,
};
const saved = webDavPlayItem("a", { ...track, id: "old", duration: 123 });

describe("WebDAV queue reconciliation", () => {
  test("matches only missing tracks within their original list and preserves queue order", () => {
    const local = { ...saved, id: "local", source: "local" as const };
    const online = { ...saved, id: "online", source: "online" as const };
    const queue = {
      list: [local, { ...saved, ownerName: "ＡＲ TIST", title: " song ", isLossless: false }, online],
      playId: local.id,
      nextId: saved.id,
    };
    const lists = [
      { id: "b", tracks: [{ ...track, id: "other" }] },
      { id: "a", tracks: [{ ...track, id: "live", duration: 142 }, track] },
    ];
    const updated = reconcileWebDavQueue(queue, lists);
    expect(updated).toEqual({ list: [local, webDavPlayItem("a", track), online], playId: local.id, nextId: "new" });
    expect(reconcileWebDavQueue(updated!, lists)).toBeUndefined();
  });

  test("leaves missing, conflicting and ambiguous recordings alone", () => {
    const queue = { list: [saved], playId: saved.id };
    expect(reconcileWebDavQueue(queue, [{ id: "b", tracks: [track] }])).toBeUndefined();
    for (const tracks of [
      [track, { ...track, id: "other" }],
      [{ ...track, duration: undefined }],
      [{ ...track, artist: "other" }],
      [{ ...track, duration: 127 }],
      [{ ...track, id: saved.id }, track],
    ]) {
      expect(reconcileWebDavQueue(queue, [{ id: "a", tracks }])).toBeUndefined();
    }
    expect(
      reconcileWebDavQueue({ list: [saved, { ...saved, id: "old2" }] }, [{ id: "a", tracks: [track] }]),
    ).toBeUndefined();
  });

  test("keeps distinct versions when one is already queued and reuses a single re-added copy", () => {
    const existing = webDavPlayItem("a", track);
    const queue = { list: [saved, existing], playId: saved.id, nextId: existing.id };
    const other = { ...track, id: "other" };
    expect(reconcileWebDavQueue(queue, [{ id: "a", tracks: [track, other] }])).toEqual({
      list: [webDavPlayItem("a", other), existing],
      playId: "other",
      nextId: existing.id,
    });
    expect(reconcileWebDavQueue(queue, [{ id: "a", tracks: [track] }])).toEqual({
      list: [existing],
      playId: existing.id,
      nextId: undefined,
    });
  });

  test("can use a single resume record without an artist only if its title and duration are unambiguous", () => {
    const queue = { list: [{ ...saved, ownerName: undefined }], playId: saved.id };
    expect(reconcileWebDavQueue(queue, [{ id: "a", tracks: [track] }])?.playId).toBe(track.id);
    expect(
      reconcileWebDavQueue(queue, [{ id: "a", tracks: [track, { ...track, id: "alt", artist: "other" }] }]),
    ).toBeUndefined();
  });
});
