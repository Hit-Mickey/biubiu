import { useEffect, useMemo, useState } from "react";

import {
  Button,
  Card,
  CardBody,
  Chip,
  Table,
  TableBody,
  TableCell,
  TableColumn,
  TableHeader,
  Radio,
  RadioGroup,
  TableRow,
  Tooltip,
} from "@heroui/react";
import { RiDeleteBinLine, RiExternalLinkLine, RiFolderLine } from "@remixicon/react";
import { filesize } from "filesize";

import { useDirectoryPath } from "@/common/hooks/use-directory-labels";
import { formatMillisecond } from "@/common/utils/time";
import { openBiliVideoLink } from "@/common/utils/url";
import Empty from "@/components/empty";
import ScrollContainer from "@/components/scroll-container";
import { useSettings } from "@/store/settings";

import DownloadActions from "./actions";
import DownloadProgress from "./progress";
import DownloadThumbnail from "./thumbnail";
import { useDownloadRows } from "./use-download-rows";
import { usePendingActions } from "./use-pending-actions";

const DownloadList = () => {
  const downloadPath = useSettings(s => s.downloadPath);
  const downloadLabel = useDirectoryPath(downloadPath);
  const isDocumentTree = downloadPath?.startsWith("content://");
  const [downloadList, setDownloadList] = useState<MediaDownloadTask[]>([]);
  const [fileType, setFileType] = useState<string>("all");
  const tasks = useMemo(
    () => (fileType === "all" ? downloadList : downloadList.filter(item => item.outputFileType === fileType)),
    [downloadList, fileType],
  );
  const { scrollRef, headingRef, toolbarRef, tableRef, rows, spacerStyle, measureRows } = useDownloadRows(
    tasks.length,
    fileType,
  );
  const { pending, lock } = usePendingActions(downloadList);

  useEffect(() => {
    let awaitingInitialList = true;
    const initList = async () => {
      const list = await window.electron.getMediaDownloadTaskList();
      if (awaitingInitialList && list.length) {
        setDownloadList(list);
      }
    };

    initList();

    const removeListener = window.electron.syncMediaDownloadTaskList(payload => {
      if (payload?.type === "full") {
        awaitingInitialList = false;
        setDownloadList(payload.data);
        // 等量替换也可能改变行高。仅全量同步时清除测量缓存，进度更新沿用原值。
        measureRows();
      } else if (payload?.type === "update") {
        const updates = new Map(payload.data.map(task => [task.id, task]));
        setDownloadList(prev => {
          return prev.map(item => {
            const updateTask = updates.get(item.id);
            return updateTask ? { ...item, ...updateTask } : item;
          });
        });
      }
    });

    return () => {
      awaitingInitialList = false;
      removeListener();
    };
  }, [measureRows]);

  const clearDownloadList = async () => {
    await window.electron.clearMediaDownloadTaskList();
  };

  const openDownloadDir = async () => {
    await window.electron.openDirectory(downloadPath);
  };

  const getFileQuality = (item: MediaDownloadTask) => {
    if (item.outputFileType === "video") {
      return item.videoResolution
        ? `${item.videoResolution}${item.videoFrameRate ? `@${item.videoFrameRate}` : ""}`
        : "";
    }

    if (item.audioCodecs === "flac") {
      return "flac";
    }

    if (item.audioCodecs?.includes("ec-3")) {
      return "杜比音频";
    }

    if (item.audioBandwidth) {
      return `${Math.round(item.audioBandwidth / 1000)} kbps`;
    }

    return "";
  };

  return (
    <ScrollContainer ref={scrollRef} enableBackToTop className="h-full w-full px-4">
      <div ref={headingRef} className="mb-2 flex items-center justify-between">
        <h1 className="page-heading flex items-center space-x-1">下载记录</h1>
        <div className="flex min-w-0 items-center space-x-1">
          <Button
            variant="flat"
            className={isDocumentTree ? "h-auto min-h-10 max-w-full min-w-0 py-2" : undefined}
            onPress={openDownloadDir}
            startContent={<RiFolderLine className="shrink-0" size={18} />}
          >
            <span
              className={isDocumentTree ? "text-start break-all whitespace-normal" : "truncate"}
              title={downloadLabel}
            >
              {downloadLabel}
            </span>
          </Button>
        </div>
      </div>
      <Card radius="md" shadow="sm">
        <CardBody>
          <div className="w-full overflow-x-auto [overflow-anchor:none]" style={spacerStyle}>
            <Table
              ref={tableRef}
              fullWidth
              radius="md"
              aria-label="下载列表"
              aria-rowcount={tasks.length + 1}
              removeWrapper
              topContent={
                <div ref={toolbarRef} className="flex justify-between">
                  <RadioGroup
                    aria-label="文件类型"
                    orientation="horizontal"
                    value={fileType}
                    onValueChange={setFileType}
                    classNames={{
                      wrapper: "gap-4",
                    }}
                  >
                    <Radio value="all">全部</Radio>
                    <Radio value="audio">音频</Radio>
                    <Radio value="video">视频</Radio>
                  </RadioGroup>
                  {Boolean(downloadList.length) && (
                    <Tooltip content="清空记录" closeDelay={0}>
                      <Button size="sm" isIconOnly aria-label="清空记录" onPress={clearDownloadList}>
                        <RiDeleteBinLine size={18} />
                      </Button>
                    </Tooltip>
                  )}
                </div>
              }
              classNames={{
                table: "download-table",
                tbody:
                  "before:table-row before:h-[var(--download-before)] before:content-[''] after:table-row after:h-[var(--download-after)] after:content-['']",
                th: "first:rounded-s-medium last:rounded-e-medium",
              }}
            >
              <TableHeader className="rounded-medium">
                <TableColumn width={350}>文件</TableColumn>
                <TableColumn align="center">状态</TableColumn>
                <TableColumn width={120} align="center">
                  大小
                </TableColumn>
                <TableColumn width={120} align="center">
                  下载时间
                </TableColumn>
                <TableColumn width={120} align="center">
                  操作
                </TableColumn>
              </TableHeader>
              <TableBody emptyContent={!tasks.length && <Empty />}>
                {rows.map(({ index }) => {
                  const item = tasks[index];
                  const quality = getFileQuality(item);

                  return (
                    <TableRow key={item.id} data-index={index} aria-rowindex={index + 2}>
                      <TableCell className="max-w-[280px] truncate">
                        <div className="flex items-center space-x-2">
                          <DownloadThumbnail key={item.cover} src={item.cover} className="mr-2 object-cover" />
                          <div className="flex min-w-0 flex-1 flex-col items-start space-y-1 overflow-hidden">
                            <div
                              className="group flex max-w-full min-w-0 cursor-pointer items-center space-x-1 hover:underline"
                              onClick={() =>
                                openBiliVideoLink({
                                  type: item.sid ? "audio" : "mv",
                                  bvid: item.bvid,
                                  sid: item.sid,
                                })
                              }
                            >
                              <span className="min-w-0 flex-auto truncate">{item.title}</span>
                              <RiExternalLinkLine className="w-0 flex-none group-hover:w-[16px]" />
                            </div>
                            {Boolean(quality) && (
                              <Chip size="sm" radius="sm" variant="flat">
                                {quality}
                              </Chip>
                            )}
                          </div>
                        </div>
                        <div className="download-file-details text-default-500 hidden text-xs">
                          {[
                            item.totalBytes ? filesize(item.totalBytes) : "",
                            item.createdTime ? formatMillisecond(item.createdTime) : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </TableCell>
                      <TableCell>
                        <DownloadProgress data={item} />
                      </TableCell>
                      <TableCell>{item.totalBytes ? filesize(item.totalBytes) : "-"}</TableCell>
                      <TableCell>{item.createdTime ? formatMillisecond(item.createdTime) : "-"}</TableCell>
                      <TableCell>
                        <DownloadActions
                          data={item}
                          pendingAction={pending.get(item.id)}
                          lockAction={action => lock(item.id, action)}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </CardBody>
      </Card>
    </ScrollContainer>
  );
};

export default DownloadList;
