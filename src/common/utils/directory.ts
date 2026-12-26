// Display only. The original URI is the permission grant and the library key.
export function directoryInfo(key: string) {
  if (!key.startsWith("content://")) return { key, path: key, lookup: false };

  try {
    const uri = new URL(key);
    const segment = /^\/(?:tree|document)\/([^/]+)/.exec(uri.pathname)?.[1];
    const id = decodeURIComponent(segment ?? "");
    const colon = id.indexOf(":");
    if (colon > 0 && uri.hostname === "com.android.externalstorage.documents") {
      const volume = id.slice(0, colon);
      const root = volume === "primary" ? "内部存储" : volume === "home" ? "文档" : volume;
      const relative = id.slice(colon + 1).replace(/^\/+|\/+$/g, "");
      return { key, path: relative ? `${root}/${relative}` : root, lookup: false };
    }
    // Other providers can use opaque document IDs instead of filesystem paths.
    if (id.includes("/")) return { key, path: id.replace(/^raw:/, "").replace(/^primary:/, "内部存储/"), lookup: true };
  } catch {
    // A stale or malformed grant should not prevent displaying the rest of the library.
  }
  return { key, path: "已选目录", lookup: true };
}

export function directoryOptions(dirs: ReturnType<typeof directoryInfo>[], names: Record<string, string>) {
  const groups = new Map<string, string[][]>();
  const items = dirs.map(({ key, path, lookup }) => {
    const display = (lookup && names[key]) || path;
    const android = key.startsWith("content://");
    const parts = display.split(android ? "/" : /[/\\]/).filter(Boolean);
    const name = parts.at(-1) ?? display;
    if (android) {
      const group = groups.get(name) ?? [];
      group.push(parts);
      groups.set(name, group);
    }
    return { key, path: display, name, parts };
  });

  return items.map(({ key, path, name, parts }, index) => {
    let label = name;
    const group = groups.get(name);
    if (group && group.length > 1 && key.startsWith("content://")) {
      // Include only as much parent context as is needed to tell equal names apart.
      let depth = 1;
      while (group.some(other => other !== parts && other.slice(-depth).join("/") === label)) {
        if (depth === parts.length) {
          label = `${label}（${index + 1}）`;
          break;
        }
        depth++;
        label = parts.slice(-depth).join("/");
      }
    }
    return { key, label, path };
  });
}
