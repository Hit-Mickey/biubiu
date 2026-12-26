import { describe, expect, it } from "vitest";

import { directoryInfo, directoryOptions } from "@/common/utils/directory";
import { localMediaUrl } from "@/common/utils/local-media-url";

const tree = (id: string) => `content://com.android.externalstorage.documents/tree/${encodeURIComponent(id)}`;
const options = (dirs: string[]) => directoryOptions(dirs.map(directoryInfo), {});

describe("目录显示", () => {
  it("只解码一次，保留中文、空格、加号及名称里的字面百分号", () => {
    const key = tree("primary:mickey_sync/music/中文歌曲 + 100% #1 %2F");
    expect(options([key])).toEqual([
      { key, label: "中文歌曲 + 100% #1 %2F", path: "内部存储/mickey_sync/music/中文歌曲 + 100% #1 %2F" },
    ]);
    expect(localMediaUrl(key)).toBe(key);
  });

  it("同名目录只补充足以区分它们的上级路径", () => {
    const dirs = ["primary:华语/收藏/现场", "primary:英文/收藏/现场", "primary:其他/现场", "primary:我的歌单"];
    expect(options(dirs.map(tree)).map(item => item.label)).toEqual([
      "华语/收藏/现场",
      "英文/收藏/现场",
      "其他/现场",
      "我的歌单",
    ]);
  });

  it("区分内置存储和存储卡，根目录也有可读名称", () => {
    expect(options([tree("primary:"), tree("primary:Music"), tree("1234-ABCD:Music")]).map(item => item.label)).toEqual(
      ["内部存储", "内部存储/Music", "1234-ABCD/Music"],
    );
  });

  it("使用文件提供方返回的真实名称，失效地址不影响其余目录", () => {
    const opaque = "content://com.android.providers.downloads.documents/tree/msd%3A128";
    const broken = "content://com.android.externalstorage.documents/tree/primary%3A%E6%";
    const dirs = [opaque, broken, tree("primary:词曲")].map(directoryInfo);
    expect(dirs.filter(d => d.lookup).map(d => d.key)).toEqual([opaque, broken]);
    expect(directoryOptions(dirs, { [opaque]: "音频下载" }).map(d => d.label)).toEqual([
      "音频下载",
      "已选目录",
      "词曲",
    ]);
  });

  it("桌面端的目录、系统默认目录和文件名中的百分号保持原样", () => {
    const paths = ["C:\\Music\\中文%2F歌曲\\", "/Users/test/Music/", "\\\\nas\\share\\音乐", "系统默认目录"];
    const result = options(paths);
    expect(result.map(item => item.label)).toEqual(["中文%2F歌曲", "Music", "音乐", "系统默认目录"]);
    expect(result.map(item => item.path)).toEqual(paths);
  });
});
