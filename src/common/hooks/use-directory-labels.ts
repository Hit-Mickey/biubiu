import { useEffect, useMemo, useState } from "react";

import { invoke } from "@tauri-apps/api/core";

import { detectPlatform } from "@/bridge/env";
import { directoryInfo, directoryOptions } from "@/common/utils/directory";

export function useDirectoryLabels(dirs: string | readonly string[]) {
  const entries = useMemo(() => (typeof dirs === "string" ? [dirs] : (dirs ?? [])).map(directoryInfo), [dirs]);
  const [names, setNames] = useState<Record<string, string>>({});

  useEffect(() => {
    if (detectPlatform() !== "android") return;
    const uris = entries.filter(entry => entry.lookup).map(entry => entry.key);
    if (!uris.length) return;

    let active = true;
    void invoke<Record<string, string>>("android_directory_names", { uris })
      .then(result => {
        if (active) setNames(result);
      })
      .catch(() => {}); // Keep the fallback if the provider is offline or access was revoked.
    return () => {
      active = false;
    };
  }, [entries]);

  return useMemo(() => directoryOptions(entries, names), [entries, names]);
}

export function useDirectoryPath(path = "") {
  return useDirectoryLabels(path)[0]?.path ?? path;
}
