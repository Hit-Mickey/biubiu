import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, ".cache", "mpv-check");
const resources = path.join(root, "src-tauri", "resources", "mpv");
const windows = process.platform === "win32";
const tar = windows ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";

function matches(file, hash) {
  return existsSync(file) && createHash("sha256").update(readFileSync(file)).digest("hex") === hash;
}

function archive(repo, tag, name, hash) {
  mkdirSync(cache, { recursive: true });
  const target = path.join(cache, name);
  if (!matches(target, hash)) {
    const url = "https://github.com/" + repo + "/releases/download/" + tag + "/" + name;
    const temp = target + "." + process.pid + ".part";
    execFileSync(windows ? "curl.exe" : "curl", ["-fLsS", "--retry", "3", "-o", temp, url], { stdio: "inherit" });
    if (!matches(temp, hash)) throw new Error("libmpv SHA-256 mismatch for " + name);
    renameSync(temp, target);
  }
  return target;
}

export function prepareAndroidMpv(abi) {
  const hashes = {
    "arm64-v8a": "4938a4b6f9d209fa1913a673affe758937b2531e2ae2760e895a3beb6e47f320",
    x86_64: "9837c71de3883d70f07eadf91ea7f6b7131e4f4d94ba2569fff35cc3ce3e9810",
  };
  if (!hashes[abi]) throw new Error("Unsupported Android ABI " + abi);
  const file = archive("media-kit/libmpv-android-audio-build", "v1.1.9", "default-" + abi + ".jar", hashes[abi]);
  const dest = path.join(root, "src-tauri", "gen", "android", "mpv", abi);
  const member = "lib/" + abi + "/libmpv.so";
  mkdirSync(dest, { recursive: true });
  const lib = windows
    ? execFileSync(tar, ["-xOf", file, member], { maxBuffer: 64 * 1024 * 1024 })
    : execFileSync("unzip", ["-p", file, member], { maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(path.join(dest, "libmpv.so"), lib);
}

export function prepareDesktopMpv() {
  if (!windows && process.platform !== "darwin") return; // Linux uses the distribution's libmpv.
  const arch = process.env.TAURI_ENV_ARCH || process.arch;
  const arm = ["aarch64", "arm64"].includes(arch);
  if (!arm && !["x64", "x86_64"].includes(arch)) throw new Error("Unsupported libmpv architecture " + arch);
  mkdirSync(resources, { recursive: true });
  if (windows) {
    const file = archive(
      "mpv-player/mpv",
      "v0.42.0",
      "libmpv-v0.42.0-" + (arm ? "aarch64" : "x86_64") + "-w64-mingw32-lgpl.zip",
      arm
        ? "e5092a8ec0878127fcac2c33d15c566c569bd9dcf13cee4829ae91a2770abbcb"
        : "8e5f77430efc53ef175804ba6618527e3af0448a0dcabf04d3cc72659d1a6fce",
    );
    execFileSync(tar, ["-xf", file, "-C", resources, "libmpv-2.dll", "LICENSE.LGPL"]);
    return;
  }

  const file = archive(
    "media-kit/libmpv-darwin-build",
    "v0.7.3",
    "libmpv-libs_v0.7.3_macos-" + (arm ? "arm64" : "amd64") + "-audio-full.tar.gz",
    arm
      ? "a44c48cf05d52cd302f1fbc63be81440251b4b992dd069e173b1883d281f89b9"
      : "a2d2104db297a6566ed512258b295ee1728c4bf4b8dc2d4c0684917e46423cfa",
  );
  execFileSync(tar, ["-xf", file, "-C", resources, "--strip-components=1"]);
  // Replace the upstream builder's absolute RPATH. All transitive dependencies
  // use @rpath, so one relative entry on the loading library covers the set.
  const player = path.join(resources, "libmpv.dylib");
  const commands = execFileSync("otool", ["-l", player], { encoding: "utf8" });
  const prefix = commands.match(/^\s+path (\/nix\/store\/[^\s]+) \(offset \d+\)/m)?.[1];
  const args = prefix ? ["-rpath", prefix, "@loader_path"] : ["-add_rpath", "@loader_path"];
  execFileSync("install_name_tool", [...args, player]);
  for (const name of readdirSync(resources).filter(item => item.endsWith(".dylib"))) {
    const lib = path.join(resources, name);
    execFileSync("codesign", ["--force", "-s", "-", lib]);
  }
}
