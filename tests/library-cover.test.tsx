import { act } from "react";
import { createRoot } from "react-dom/client";

import { expect, it, vi } from "vitest";

import { setMediaServerConfig } from "@/bridge/media-url";
import LibraryCover from "@/components/music-list-item/library-cover";

it("loads only visible artwork and cannot show a previous row's cover after filtering", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let show: (image: HTMLImageElement) => void;
  const unobserve = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { target: HTMLImageElement; isIntersecting: boolean }[]) => void) {
        show = image => callback([{ target: image, isIntersecting: true }]);
      }
      observe = vi.fn();
      unobserve = unobserve;
    },
  );
  setMediaServerConfig("http://127.0.0.1:45678", "session");
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  try {
    await act(() => root.render(<LibraryCover title="First" id="one" listId="remote" />));
    const first = mount.querySelector("img")!;
    expect(first.src).toBe("");
    show!(first);
    expect(first.src).toContain("/thumbnail/webdav/remote/one?");
    await act(() => root.render(<LibraryCover title="第二首" id="two" revision={2} />));
    expect(unobserve).toHaveBeenCalledWith(first);
    const second = mount.querySelector("img")!;
    expect(first).not.toBe(second);
    first.dispatchEvent(new Event("load"));
    expect(second.classList.contains("invisible")).toBe(true);
    show!(second);
    expect(second.src).toContain("/thumbnail/local/two?token=session&v=2");
    second.dispatchEvent(new Event("load"));
    expect(second.classList.contains("invisible")).toBe(false);
    await act(() => root.render(<LibraryCover title="无封面" />));
    expect(mount.querySelector("img")).toBeNull();
    expect(mount.textContent).toBe("无");
  } finally {
    await act(() => root.unmount());
    mount.remove();
    setMediaServerConfig("", "");
    vi.unstubAllGlobals();
  }
});
