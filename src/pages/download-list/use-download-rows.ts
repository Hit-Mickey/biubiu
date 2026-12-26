import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { useVirtualizer } from "@tanstack/react-virtual";

import type { ScrollRefObject } from "@/components/scroll-container";

export function useDownloadRows(count: number, fileType: string) {
  const scrollRef = useRef<ScrollRefObject>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const compact = document.documentElement.dataset.platform === "android" && window.innerWidth <= 767;
  const virtualizer = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    count,
    getScrollElement: () => viewport,
    estimateSize: () => (compact ? 84 : 64),
    overscan: 4,
    scrollMargin,
  });
  const rows = virtualizer.getVirtualItems();

  // OverlayScrollbars 有时要到下一帧才会完成初始化。
  useEffect(() => {
    let frame: number;
    const connect = () => {
      const element = scrollRef.current?.osInstance()?.elements().viewport;
      if (element) setViewport(element);
      else frame = requestAnimationFrame(connect);
    };
    connect();
    return () => cancelAnimationFrame(frame);
  }, []);

  // 继续使用整页滚动。目录名、筛选栏和表头都在表体之前，手机上可能换行。
  useLayoutEffect(() => {
    const element = viewport;
    const table = tableRef.current;
    if (!element || !table) return;
    let width = element.clientWidth;
    const update = () => {
      const body = table.tBodies[0];
      if (!body) return;
      setScrollMargin(
        Math.round(body.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop),
      );
      if (element.clientWidth !== width) {
        width = element.clientWidth;
        virtualizer.measure();
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    for (const node of [element, headingRef.current, toolbarRef.current, table.tHead]) {
      if (node) observer.observe(node);
    }
    return () => observer.disconnect();
  }, [viewport, virtualizer]);

  useLayoutEffect(() => {
    virtualizer.measure();
  }, [virtualizer, fileType]);

  // HeroUI 的 TableRow 是集合描述，实际的 tr 由 Table 创建。
  useLayoutEffect(() => {
    virtualizer.measureElement(null);
    const body = tableRef.current?.tBodies[0];
    if (!body || !rows.length) return;
    for (let index = 0; index < body.rows.length; index++) {
      virtualizer.measureElement(body.rows[index]);
    }
  }, [virtualizer, rows]);

  // 用表体的前后伪元素占位，保持原生列宽、横向滚动和键盘导航。
  const before = rows.length ? rows[0].start - scrollMargin : 0;
  const end = rows.length ? rows[rows.length - 1].end - scrollMargin : 0;
  const spacerStyle = {
    "--download-before": `${before}px`,
    "--download-after": `${Math.max(0, virtualizer.getTotalSize() - end)}px`,
  } as CSSProperties;
  return { scrollRef, headingRef, toolbarRef, tableRef, rows, spacerStyle, measureRows: virtualizer.measure };
}
