import { Suspense, useEffect, useState, type PropsWithChildren } from "react";

interface Props {
  isOpen: boolean;
  /** Omit to keep local state. Use 0 for dialogs without an exit animation. */
  unmountAfterMs?: number;
}

export default function LoadOnOpen({ isOpen, unmountAfterMs, children }: PropsWithChildren<Props>) {
  const [mounted, setMounted] = useState(isOpen);
  useEffect(() => {
    if (unmountAfterMs === 0) return;
    if (isOpen) {
      setMounted(true);
      return;
    }
    if (!mounted || unmountAfterMs === undefined) return;
    const timer = setTimeout(() => setMounted(false), unmountAfterMs);
    return () => clearTimeout(timer);
  }, [isOpen, mounted, unmountAfterMs]);

  if (!isOpen && (!mounted || unmountAfterMs === 0)) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}
