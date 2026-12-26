import { useEffect, useState } from "react";
import { useParams } from "react-router";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Checkbox, addToast } from "@heroui/react";
import clx from "classnames";

import { CollectionType } from "@/common/constants/collection";
import { getAllFavMedia } from "@/common/utils/fav";
import { VirtualList } from "@/components/virtual-list";
import DownloadThumbnail from "@/pages/download-list/thumbnail";
import { getUserVideoArchivesList } from "@/service/user-video-archives-list";

interface DownloadSelectModalProps {
  type: CollectionType;
  outputFileType: MediaDownloadOutputFileType;
  mediaCount?: number;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

const DownloadSelectModal = ({ type, outputFileType, mediaCount, isOpen, onOpenChange }: DownloadSelectModalProps) => {
  const { id } = useParams();
  const [list, setList] = useState<MediaDownloadInfo[]>([]);
  // 默认全选不复制整张列表。手动选择按行号区分重复媒体，并保留勾选顺序。
  const [selected, setSelected] = useState<Set<number> | null>(null);

  useEffect(() => {
    setList([]);
    setSelected(null);
    if (!isOpen) return;

    let active = true;
    const getMedias = async () => {
      if (type === CollectionType.Favorite) {
        const medias = await getAllFavMedia({ id: id! });
        if (!active) return;
        const items = outputFileType === "video" ? medias.filter(item => item.type === "mv") : medias;
        setList(
          items.map(item => ({
            outputFileType,
            bvid: item.type === "mv" ? item.bvid : undefined,
            sid: item.type === "audio" ? item.sid : undefined,
            title: item.title,
            cover: item.cover,
          })),
        );
      } else {
        const res = await getUserVideoArchivesList({ season_id: Number(id) });
        if (!active || res.code !== 0) return;
        setList(res.data.medias.map(({ bvid, title, cover }) => ({ outputFileType, bvid, title, cover })));
      }
    };
    void getMedias();
    return () => {
      active = false;
    };
  }, [id, isOpen, type, mediaCount, outputFileType]);

  const select = (index: number, checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev ?? list.keys());
      if (checked) next.add(index);
      else next.delete(index);
      return next;
    });
  };

  const handleDownload = async () => {
    const tasks = selected ? Array.from(selected, index => list[index]) : list;
    if (!tasks.length) return;
    await window.electron.addMediaDownloadTaskList(tasks);
    onOpenChange(false);
    addToast({
      title: "下载任务已添加",
      color: "success",
    });
  };

  return (
    <Modal radius="md" disableAnimation scrollBehavior="inside" isOpen={isOpen} onOpenChange={onOpenChange}>
      <ModalContent>
        <ModalHeader>选择要下载的{outputFileType === "audio" ? "音频" : "视频"}</ModalHeader>
        <ModalBody className="min-h-0 px-0 pb-0">
          {/* 48px 封面、上下各 8px 内边距及 1px 边框，末行间距沿用弹窗底部的 8px。 */}
          <VirtualList
            className="min-h-0 px-4"
            data={list}
            itemHeight={74}
            overscan={3}
            renderItem={(item, { index }) => {
              const isSelected = selected?.has(index) ?? true;

              return (
                <div
                  aria-label={item.title}
                  onClick={() => select(index, !isSelected)}
                  className={clx(
                    "rounded-medium hover:bg-content2 border-content2 flex w-full cursor-default items-center justify-between border-1 px-4 py-2",
                    {
                      "border-primary": isSelected,
                    },
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center">
                    <DownloadThumbnail
                      key={item.cover}
                      src={item.cover}
                      alt={item.title}
                      className="h-12 w-12 flex-none"
                    />
                    <span className="ml-2 min-w-0 flex-1 truncate">{item.title}</span>
                  </div>
                  <Checkbox
                    color="primary"
                    disableAnimation
                    aria-label={item.title}
                    isSelected={isSelected}
                    className="ml-2"
                    onClick={event => event.stopPropagation()}
                    onValueChange={checked => select(index, checked)}
                  />
                </div>
              );
            }}
          />
        </ModalBody>
        <ModalFooter>
          <Checkbox
            color="primary"
            disableAnimation
            isSelected={selected === null || selected.size === list.length}
            onValueChange={checked => setSelected(checked ? null : new Set())}
            className="mr-2"
          >
            全选
          </Checkbox>
          <Button color="primary" onPress={handleDownload}>
            下载
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default DownloadSelectModal;
