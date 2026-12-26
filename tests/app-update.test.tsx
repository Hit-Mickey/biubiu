import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ReleaseNoteModal from "@/components/release-note-modal";
import { useAppUpdateStore } from "@/store/app-update";
import { useModalStore } from "@/store/modal";

vi.mock("@/components/typography", () => ({ default: () => null }));
vi.mock("@heroui/react", () => {
  const Container = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    Modal: ({ isOpen, children }: PropsWithChildren<{ isOpen: boolean }>) => (isOpen ? children : null),
    ModalContent: Container,
    ModalHeader: Container,
    ModalBody: Container,
    ModalFooter: Container,
    Progress: ({ value }: { value?: number }) => <progress value={value} max={100} />,
    Button: ({ children, onPress, isDisabled }: PropsWithChildren<{ onPress: VoidFunction; isDisabled?: boolean }>) => (
      <button type="button" onClick={onPress} disabled={isDisabled}>
        {children}
      </button>
    ),
    addToast: vi.fn(),
  };
});

let host: HTMLDivElement;
let root: Root;
let onProgress: (progress: AppUpdateProgress) => void;
const install = vi.fn<ElectronAPI["downloadAndInstallUpdate"]>();
const getProgress = vi.fn<ElectronAPI["getUpdateProgress"]>();
const showPackage = vi.fn<ElectronAPI["showFileInFolder"]>();
const button = () => host.querySelector("button")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", {
    usesSystemInstaller: () => false,
    getUpdateProgress: getProgress.mockResolvedValue(null),
    downloadAndInstallUpdate: install,
    showFileInFolder: showPackage,
    onUpdateProgress: (cb: typeof onProgress) => {
      onProgress = cb;
      return () => {};
    },
  });
  useAppUpdateStore.setState({ latestVersion: "2.2.0", isUpdateAvailable: true });
  useModalStore.getState().onOpenReleaseNoteModal();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  useModalStore.getState().onCloseReleaseNoteModal();
});

describe("应用内更新", () => {
  it("只在用户点击后发起一次安装，下载和安装时禁用按钮", async () => {
    let finish!: (value: AppUpdateProgress) => void;
    install.mockReturnValue(
      new Promise(resolve => {
        finish = resolve;
      }),
    );
    await act(async () => root.render(<ReleaseNoteModal />));
    expect(install).not.toHaveBeenCalled();
    expect(button().textContent).toBe("下载并安装");
    expect(host.textContent).toContain("自动安装并重启");
    await act(async () => button().click());
    expect(install).toHaveBeenCalledWith("2.2.0");
    await act(async () =>
      onProgress({
        status: "downloading",
        progress: { percent: 50, transferred: 5, total: 10, delta: 5, bytesPerSecond: 1 },
      }),
    );
    expect(host.querySelector("progress")?.value).toBe(50);
    expect(button().disabled).toBe(true);
    await act(async () => onProgress({ status: "installing" }));
    expect(button().disabled).toBe(true);
    await act(async () => button().click());
    await act(async () => finish({ status: "restarting" }));
    expect(install).toHaveBeenCalledTimes(1);
    expect(button().textContent).toBe("正在重启");
    expect(host.textContent).not.toContain("退出并安装");
  });

  it("重新打开弹窗恢复后台任务，不会重复启动安装", async () => {
    getProgress.mockResolvedValue({ status: "installing" });
    await act(async () => root.render(<ReleaseNoteModal />));
    expect(button().disabled).toBe(true);
    await act(async () => useModalStore.getState().onCloseReleaseNoteModal());
    getProgress.mockResolvedValue({ status: "opened" });
    await act(async () => useModalStore.getState().onOpenReleaseNoteModal());
    expect(button().textContent).toBe("重新打开");
    expect(install).not.toHaveBeenCalled();
  });

  it("需要系统确认时直接打开系统安装程序，取消后可以再次打开", async () => {
    window.electron.usesSystemInstaller = () => true;
    install.mockResolvedValue({ status: "opened" });
    await act(async () => root.render(<ReleaseNoteModal />));
    expect(host.textContent).toContain("按系统提示确认安装");
    await act(async () => button().click());
    expect(button().textContent).toBe("重新打开");
    await act(async () => button().click());
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("校验失败可重试，手动安装入口只打开已校验文件的目录", async () => {
    install
      .mockResolvedValueOnce({ status: "error", message: "安装包校验失败" })
      .mockResolvedValueOnce({ status: "manual", filePath: "app.zip", message: "应用目录只读" });
    showPackage.mockResolvedValue(true);
    await act(async () => root.render(<ReleaseNoteModal />));
    await act(async () => button().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("安装包校验失败");
    expect(button().textContent).toBe("重试");
    await act(async () => button().click());
    expect(button().textContent).toBe("查看安装包");
    await act(async () => button().click());
    expect(showPackage).toHaveBeenCalledWith("app.zip");
    expect(install).toHaveBeenCalledTimes(2);
  });
});
