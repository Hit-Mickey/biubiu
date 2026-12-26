import { useState } from "react";

import { RiEqualizerLine, RiCloseLine } from "@remixicon/react";

import { detectPlatform } from "@/bridge/env";
import IconButton from "@/components/icon-button";

// Keep the selected directory, sort and search in the page state while the controls are folded.
export function useLibraryTools(label: string, active = false) {
  const android = detectPlatform() === "android";
  const [expanded, setExpanded] = useState(false);
  return {
    android,
    showTools: !android || expanded,
    toggle: android && (
      <IconButton
        aria-label={expanded ? "收起管理选项" : label}
        aria-expanded={expanded}
        onPress={() => setExpanded(value => !value)}
        className={active || expanded ? "text-primary size-10" : "size-10"}
      >
        {expanded ? <RiCloseLine size={21} /> : <RiEqualizerLine size={19} />}
      </IconButton>
    ),
  };
}
