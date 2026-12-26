interface AppUpdateReleaseInfo {
  /** 最新版本 */
  latestVersion?: string;
  /** html 字符串 */
  releaseNotes?: string;
}

interface CheckAppUpdateResult extends AppUpdateReleaseInfo {
  isUpdateAvailable?: boolean;
  noPublishedReleases?: true;
  error?: string;
}

interface DownloadAppProgressInfo {
  total: number;
  delta: number;
  transferred: number;
  percent: number;
  bytesPerSecond: number;
}

type AppUpdateProgress =
  | { status: "downloading"; progress: DownloadAppProgressInfo | null }
  | { status: "installing" | "restarting" | "opened" }
  | { status: "manual"; filePath: string; message: string }
  | { status: "error"; message: string };
