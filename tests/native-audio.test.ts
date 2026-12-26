import { afterEach, expect, it, vi } from "vitest";

import { NativeAudioAdapter, type NativeAudioStateSnapshot } from "@/bridge/native-audio";

const { handlers, invoke } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    handlers.set(name, callback);
    return () => handlers.delete(name);
  },
}));

function state(timeline: number, currentTime: number): NativeAudioStateSnapshot {
  return {
    timeline,
    src: "biu-webdav://audio/list/song",
    currentTime,
    duration: 120,
    isPlaying: true,
    volume: 1,
    muted: false,
    rate: 1,
    looping: false,
  };
}
const send = (name: string, payload: unknown) => handlers.get("audio://" + name)!({ payload });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  handlers.clear();
  invoke.mockReset();
});

it("ignores late progress, errors and end notifications after a seek or a native track switch", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(performance, "now").mockReturnValue(10);
  const audio = new NativeAudioAdapter();
  await vi.waitFor(() => expect(handlers.size).toBe(4));
  audio.adoptSnapshot(state(2, 10));
  const ended = vi.fn();
  audio.onended = ended;
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  audio.currentTime = 30;
  audio.currentTime = 55;
  expect(invoke).toHaveBeenLastCalledWith("audio_seek", { src: audio.src, positionSecs: 55 });
  first.resolve();
  await first.promise;
  expect(audio.seeking).toBe(true);
  send("state", state(3, 30));
  send("state", state(4, 55));
  expect(audio.currentTime).toBe(55);
  last.resolve();
  await last.promise;
  expect(audio.seeking).toBe(false);
  send("progress", state(3, 31));
  send("error", { timeline: 3, code: 3 });
  send("ended", { timeline: 2 });
  expect(audio.currentTime).toBe(55);
  expect(audio.error).toBeNull();
  expect(ended).not.toHaveBeenCalled();
  send("progress", state(4, 56));
  expect(audio.currentTime).toBe(56);
  audio.adoptSnapshot({ ...state(5, 1), src: "file:///new.flac" });
  send("progress", state(4, 57));
  expect(audio.currentTime).toBe(1);
  audio.src = "file:///another.flac";
  expect(audio.currentTime).toBe(0);
  expect(audio.paused).toBe(true);
});

it("bounds interpolation while buffering, then follows the actual output clock", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const audio = new NativeAudioAdapter();
  await vi.waitFor(() => expect(handlers.size).toBe(4));
  audio.adoptSnapshot(state(1, 10));
  now.mockReturnValue(20_000);
  expect(audio.currentTime).toBeLessThanOrEqual(10.2);
  send("state", { ...state(1, 10.1), isPlaying: false });
  send("progress", state(1, 14));
  expect(audio.currentTime).toBe(10.1);
});
