import { translationSuffix } from "./line-layout";

// Send one compact, timed track to Android. Keep word timings and other editor data in the player.
export function statusLyricsSheet(lines: readonly LyricLine[], hideTranslation: boolean) {
  const rows: [number, string][] = [];
  for (const line of lines) {
    const time = Math.round(line.time);
    const text = line.text.replace(/[\r\n]+/g, " ").trim();
    if (!text || !Number.isFinite(time) || time < 0) continue;
    const previous = rows.at(-1);
    if (previous && previous[0] === time) {
      if (!hideTranslation) previous[1] += translationSuffix(previous[1], text);
      continue;
    }
    const translation = hideTranslation
      ? ""
      : translationSuffix(text, line.translation?.replace(/[\r\n]+/g, " ").trim());
    rows.push([time, text + translation]);
  }
  return rows;
}
