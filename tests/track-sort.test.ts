import { describe, expect, it } from "vitest";

import { defaultSort, sortFields, sortTracks } from "@/components/track-sort/order";

describe("local and remote library sorting", () => {
  const songs = [
    {
      filename: "10.mp3",
      title: "B",
      artist: "歌手2",
      album: "专辑3",
      size: 100,
      createdAt: 10,
      modifiedAt: 20,
      duration: 22,
    },
    {
      filename: "2.mp3",
      title: "A",
      artist: "歌手1",
      album: "专辑1",
      size: 20,
      createdAt: 3,
      modifiedAt: 5,
      duration: 9,
    },
  ];
  it("preserves scan order and does not mutate the library", () => {
    expect(sortTracks(songs, defaultSort)).toBe(songs);
    for (const { key } of sortFields.slice(1)) {
      expect(sortTracks(songs, { key, descending: false })).toEqual([songs[1], songs[0]]);
      expect(sortTracks(songs, { key, descending: true })).toEqual(songs);
    }
    expect(songs[0].filename).toBe("10.mp3");
  });
  it("puts files without artist tags last in either direction", () => {
    const empty = { filename: "1.mp3", title: "untagged", artist: "" };
    for (const descending of [true, false]) {
      expect(sortTracks([empty, ...songs], { key: "artist", descending }).at(-1)).toBe(empty);
    }
  });
});
