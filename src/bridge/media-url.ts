import { webDavScheme } from "@shared/webdav";

import { isTauriRuntime } from "./env";

let mediaBase = "";
let mediaToken = "";

function readInjected() {
  if (typeof window === "undefined") return;
  const cfg = window.__BIUBIU_RUNTIME__;
  if (cfg?.base) mediaBase = cfg.base.replace(/\/+$/, "");
  if (cfg?.token) mediaToken = cfg.token;
}

readInjected();

export function setMediaServerConfig(base: string, token: string) {
  mediaBase = base.replace(/\/+$/, "");
  mediaToken = token;
}

function getMediaServerConfig() {
  if (!mediaBase) readInjected();
  return { base: mediaBase, token: mediaToken };
}

/** Only opaque library IDs cross the media bridge. Never persist the session token in the queue. */
export function libraryThumbnailUrl(id: string, listId?: string, revision?: string | number) {
  const { base, token } = getMediaServerConfig();
  if (!base || !token || !/^[\w-]+$/.test(id) || (listId !== undefined && !/^[\w-]+$/.test(listId))) return;
  const route = listId ? `webdav/${listId}` : "local";
  const version = revision == null ? "" : `&v=${encodeURIComponent(revision)}`;
  return `${base}/thumbnail/${route}/${id}?token=${encodeURIComponent(token)}${version}`;
}

/**
 * Resolve biu-webdav:// URLs to loopback HTTP URLs when running under Tauri.
 * Standard http(s) URLs pass through unchanged.
 */
export function resolveMediaUrl(url?: string, coverEdge?: 128 | 256): string | undefined {
  if (!url) return url;
  if (!isTauriRuntime()) return url;

  if (
    window.__BIUBIU_RUNTIME__?.platform === "android" &&
    /^http:\/\/(?:[a-z0-9-]+\.)*(?:hdslb\.com|biliimg\.com)\//i.test(url)
  ) {
    return "https:" + url.slice(5);
  }

  const local = /^biu-local:\/\/cover\/([\w-]+)$/.exec(url);
  if (local) {
    const { base, token } = getMediaServerConfig();
    if (!base || !token) return;
    const edge = coverEdge ? `&edge=${coverEdge}` : "";
    return `${base}/local/cover/${local[1]}?token=${encodeURIComponent(token)}${edge}`;
  }
  const prefix = `${webDavScheme}://`;
  if (url.startsWith(prefix)) {
    const { base, token } = getMediaServerConfig();
    if (!base) return url;
    const rest = url.slice(prefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0) return url;
    const kind = rest.slice(0, slashIdx);
    const pathPart = rest.slice(slashIdx + 1);
    const edge = kind === "cover" && coverEdge ? `&edge=${coverEdge}` : "";
    const query = token ? `?token=${encodeURIComponent(token)}${edge}` : "";
    return `${base}/webdav/${kind}/${pathPart}${query}`;
  }

  return url;
}
