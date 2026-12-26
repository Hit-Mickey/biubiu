import { useEffect, useRef, useState } from "react";

import { addToast, Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress } from "@heroui/react";
import { filesize } from "filesize";
import { useShallow } from "zustand/react/shallow";

import { useAppUpdateStore } from "@/store/app-update";
import { useModalStore } from "@/store/modal";

import Typography from "../typography";

const ReleaseNoteModal = () => {
  const { isReleaseNoteModalOpen, onReleaseNoteModalOpenChange } = useModalStore(
    useShallow(state => ({
      isReleaseNoteModalOpen: state.isReleaseNoteModalOpen,
      onReleaseNoteModalOpenChange: state.onReleaseNoteModalOpenChange,
    })),
  );
  const releaseNotes = useAppUpdateStore(state => state.releaseNotes);
  const latestVersion = useAppUpdateStore(state => state.latestVersion);
  const [update, setUpdate] = useState<AppUpdateProgress | null>(null);
  const revision = useRef(0);
  const systemInstaller = window.electron.usesSystemInstaller();
  const status = update?.status;
  const busy = status === "downloading" || status === "installing" || status === "restarting";
  const progress = update?.status === "downloading" ? update.progress : null;

  useEffect(() => {
    if (!isReleaseNoteModalOpen) return;

    // A tray restore can create a fresh WebView in the middle of an update.
    let active = true;
    const current = revision.current;
    const removeListener = window.electron.onUpdateProgress(info => {
      revision.current++;
      setUpdate(info);
    });
    void window.electron
      .getUpdateProgress()
      .then(info => {
        if (active && revision.current === current) setUpdate(info);
      })
      .catch(() => {
        if (active && revision.current === current) setUpdate({ status: "error", message: "无法读取更新进度" });
      });
    return () => {
      active = false;
      removeListener();
    };
  }, [isReleaseNoteModalOpen, latestVersion]);

  const showPackage = async (filePath: string) => {
    try {
      if (!(await window.electron.showFileInFolder(filePath))) throw new Error("无法打开安装包文件夹");
    } catch (e) {
      addToast({ title: e instanceof Error ? e.message : String(e), color: "danger" });
    }
  };

  const startUpdate = async () => {
    if (busy || !latestVersion) return;
    revision.current++;
    setUpdate({ status: "downloading", progress: null });
    try {
      setUpdate(await window.electron.downloadAndInstallUpdate(latestVersion));
    } catch (e) {
      setUpdate({ status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  let label = "下载并安装";
  let hint = systemInstaller ? "下载后请按系统提示确认安装。" : "校验通过后将保存播放进度，自动安装并重启 BiuBiu。";
  switch (update?.status) {
    case "downloading":
      label = progress ? `下载中 ${Math.floor(progress.percent)}%` : "准备中";
      if (progress)
        hint = `${filesize(progress.transferred)} / ${filesize(progress.total)} · ${filesize(progress.bytesPerSecond)}/s`;
      break;
    case "installing":
      label = "正在安装";
      break;
    case "restarting":
      label = "正在重启";
      hint = "正在保存播放进度，请稍候。";
      break;
    case "opened":
      label = "重新打开";
      hint = "已打开安装程序，请按系统提示完成更新。";
      break;
    case "manual":
    case "error":
      label = "重试";
      hint = update.message;
      break;
  }

  return (
    <Modal
      radius="md"
      shouldBlockScroll={false}
      scrollBehavior="inside"
      size="lg"
      isOpen={isReleaseNoteModalOpen}
      onOpenChange={onReleaseNoteModalOpenChange}
      isKeyboardDismissDisabled
      isDismissable={false}
      disableAnimation
    >
      <ModalContent>
        <ModalHeader>✨ 有新版本更新{latestVersion && ` v${latestVersion}`}</ModalHeader>
        <ModalBody className="px-0">
          {releaseNotes?.trim() ? (
            <Typography content={releaseNotes} />
          ) : (
            <div className="text-center text-sm text-zinc-500 dark:text-zinc-400">暂无更新日志</div>
          )}
        </ModalBody>
        {busy && (
          <Progress
            aria-label="更新进度"
            radius="none"
            className="w-full"
            color="primary"
            value={progress?.percent}
            isIndeterminate={!progress}
          />
        )}
        <ModalFooter className="flex-wrap items-center justify-end">
          <div
            role={status === "error" ? "alert" : "status"}
            className={`min-w-0 flex-[1_1_12rem] text-sm [overflow-wrap:anywhere] ${status === "error" ? "text-danger" : "text-default-500"}`}
          >
            {hint}
          </div>
          {update?.status === "manual" && (
            <Button variant="flat" onPress={() => showPackage(update.filePath)}>
              查看安装包
            </Button>
          )}
          <Button color="primary" isDisabled={!latestVersion || busy} isLoading={busy} onPress={startUpdate}>
            {label}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default ReleaseNoteModal;
