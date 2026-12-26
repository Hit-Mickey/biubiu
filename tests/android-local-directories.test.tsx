import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { addToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";

import LocalMusicPage from "@/pages/local-music";
import { useSettings } from "@/store/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@heroui/react", async original => ({
  ...(await original<typeof import("@heroui/react")>()),
  addToast: vi.fn(),
}));
vi.mock("@/components/scroll-container", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@/store/play-list", () => ({ usePlayList: vi.fn() }));

it("Android 切换同名目录保留完整授权地址，补充目录名称不会重新扫描", async () => {
  const tree = (path: string) => `content://com.android.externalstorage.documents/tree/${encodeURIComponent(path)}`;
  const first = tree("primary:流行/收藏");
  const second = tree("primary:民谣/收藏");
  const other = "content://com.android.providers.downloads.documents/tree/msd%3A123";
  const dirs = [first, second, other];
  const scanLocalMusic = vi.fn().mockResolvedValue({
    items: [{ dir: second, id: "song", title: "曲目", filename: "曲目.mp3" }],
    unavailable: [first],
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__BIUBIU_RUNTIME__", { platform: "android" });
  vi.stubGlobal("electron", { scanLocalMusic, setStore: vi.fn() });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.mocked(invoke).mockResolvedValue({ [other]: "系统下载" });
  const previous = useSettings.getState().localMusicDirs;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useSettings.setState({ localMusicDirs: dirs });
    await act(async () => root.render(<LocalMusicPage />));
    expect(invoke).toHaveBeenCalledWith("android_directory_names", { uris: [other] });
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ description: "内部存储/流行/收藏" }));
    const manage = host.querySelector<HTMLButtonElement>('button[aria-label="管理本地目录"]')!;
    await act(async () => {
      manage.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      manage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      manage.click();
    });
    const select = host.querySelector<HTMLSelectElement>(".library-directories select")!;
    expect(Array.from(select.options, option => option.text).filter(Boolean)).toEqual([
      "全部目录",
      "流行/收藏",
      "民谣/收藏",
      "系统下载",
    ]);
    await act(async () => {
      select.value = second;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe(second);
    expect(host.querySelector(".phone-count")).toHaveTextContent("民谣/收藏· 1 首");
    expect(host.textContent).not.toContain("primary%");
    expect(scanLocalMusic).toHaveBeenCalledWith(dirs, false);
    expect(scanLocalMusic).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useSettings.setState({ localMusicDirs: previous });
    vi.unstubAllGlobals();
  }
});
