import { useCallback, useEffect, useRef, useState } from "react";

export type PendingAction = "pause" | "resume" | "retry" | "delete";

// 滚出视口会卸载行，操作锁按任务保留到状态更新或原来的两秒超时。
export function usePendingActions(tasks: MediaDownloadTask[]) {
  const [pending, setPending] = useState(() => new Map<string, PendingAction>());
  const timeouts = useRef(new Map<string, number>());

  const unlock = useCallback((id: string) => {
    window.clearTimeout(timeouts.current.get(id));
    timeouts.current.delete(id);
    setPending(prev => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const lock = useCallback(
    (id: string, action: PendingAction) => {
      if (timeouts.current.has(id)) return false;
      timeouts.current.set(
        id,
        window.setTimeout(() => unlock(id), 2000),
      );
      setPending(prev => new Map(prev).set(id, action));
      return true;
    },
    [unlock],
  );

  useEffect(() => {
    for (const [id, action] of pending) {
      const status = tasks.find(task => task.id === id)?.status;
      if (
        !status ||
        (action === "pause" && status !== "downloading") ||
        (action === "resume" && !["downloadPaused", "mergePaused", "convertPaused"].includes(status)) ||
        (action === "retry" && status !== "failed")
      ) {
        unlock(id);
      }
    }
  }, [tasks, pending, unlock]);

  useEffect(() => {
    const active = timeouts.current;
    return () => {
      for (const timer of active.values()) window.clearTimeout(timer);
      active.clear();
    };
  }, []);

  return { pending, lock };
}
