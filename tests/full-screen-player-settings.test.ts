import { expect, it } from "vitest";

import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";

it("keeps supported player preferences and drops obsolete settings on upgrade", async () => {
  const key = "full-screen-player-settings";
  const preferences = {
    showLyrics: false,
    splitBilingual: false,
    showCover: false,
    showBlurredBackground: false,
    backgroundColor: "#112233",
    lyricsColor: "#abcdef",
  };
  localStorage.setItem(key, JSON.stringify({ version: 0, state: { ...preferences, obsolete: true } }));
  await useFullScreenPlayerSettings.persist.rehydrate();

  const settings = useFullScreenPlayerSettings.getState();
  expect(settings).toMatchObject(preferences);
  expect(settings).not.toHaveProperty("obsolete");
  expect(JSON.parse(localStorage.getItem(key)!)).toHaveProperty("state", preferences);
});
