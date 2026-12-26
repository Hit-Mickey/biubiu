use std::os::windows::{fs::MetadataExt, process::CommandExt};
use std::path::Path;
use std::process::Command;
use std::{fs, io};

// Only replace release payloads. The portable directory may also contain music,
// settings or other files belonging to the user. Swap the executable last.
const PAYLOAD: &[&str] = &[
    "icons/logo.png",
    "icons/tray.ico",
    "icons/prev.png",
    "icons/next.png",
    "icons/play.png",
    "icons/pause.png",
    "resources/ffmpeg/COPYING.LGPLv2.1",
    "resources/ffmpeg/ffmpeg.exe",
    "resources/mpv/LICENSE.LGPL",
    "resources/mpv/NOTICE.md",
    "resources/mpv/libmpv-2.dll",
    "WebView2Loader.dll",
    "biubiu.exe",
];
const BACKUP: &str = ".biubiu-previous";
const COMPLETE: &str = "update-complete";

fn check_entry(path: &Path, directory: bool) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    // Reject links and junctions in the destination and in the extracted package.
    let expected_type = if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    };
    if meta.file_attributes() & 0x400 != 0 || !expected_type {
        return Err(io::Error::other("便携目录中存在无效路径"));
    }
    Ok(())
}

fn backup_name(relative: &str) -> String {
    relative.replace('/', "_")
}

// A running executable and loaded DLLs can be renamed but remain locked against
// deletion until this instance exits. Remove only our completed backup files.
fn cleanup(root: &Path) -> io::Result<()> {
    let backup = root.join(BACKUP);
    if !backup.try_exists()? {
        return Ok(());
    }
    check_entry(&backup, true)?;
    check_entry(&backup.join(COMPLETE), false)?;
    for relative in PAYLOAD {
        let old = backup.join(backup_name(relative));
        if old.try_exists()? {
            check_entry(&old, false)?;
            fs::remove_file(old)?;
        }
    }
    fs::remove_file(backup.join(COMPLETE))?;
    fs::remove_dir(backup)
}

pub(in crate::updater) fn cleanup_previous() {
    if let Some(root) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_owned))
    {
        let _ = cleanup(&root);
    }
}

pub(super) fn replace(archive: &Path) -> io::Result<()> {
    let exe = std::env::current_exe()?;
    let root = exe
        .parent()
        .filter(|_| exe.ends_with("biubiu.exe"))
        .ok_or_else(|| io::Error::other("便携程序路径无效"))?;
    let stage = tempfile::tempdir_in(root)?;
    let windows = std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("缺少系统目录"))?;
    let status = Command::new(Path::new(&windows).join("System32/tar.exe"))
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(stage.path())
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .status()?;
    if !status.success() {
        return Err(io::Error::other("解压失败"));
    }
    swap_files(root, stage.path())
}

fn swap_files(root: &Path, stage: &Path) -> io::Result<()> {
    for base in [root, stage] {
        check_entry(&base.join("portable.flag"), false)?;
        for dir in ["icons", "resources", "resources/ffmpeg", "resources/mpv"] {
            check_entry(&base.join(dir), true)?;
        }
    }
    let mut files = Vec::new();
    for &relative in PAYLOAD {
        let new = stage.join(relative);
        if relative == "WebView2Loader.dll" && !new.try_exists()? {
            continue;
        }
        check_entry(&new, false)?;
        if new.metadata()?.len() == 0 {
            return Err(io::Error::other("便携版文件为空"));
        }
        let old = root.join(relative);
        if old.try_exists()? {
            check_entry(&old, false)?;
        }
        files.push(relative);
    }

    cleanup(root)?;
    let backup = root.join(BACKUP);
    fs::create_dir(&backup)?;
    let mut journal = Vec::new();
    let result = (|| {
        for relative in files {
            let dest = root.join(relative);
            let old = backup.join(backup_name(relative));
            if dest.try_exists()? {
                fs::rename(&dest, &old)?;
                journal.push((old, dest.clone()));
            }
            let new = stage.join(relative);
            fs::rename(&new, &dest)?;
            journal.push((dest, new));
        }
        fs::write(backup.join(COMPLETE), b"")
    })();
    if result.is_err() {
        let mut restored = true;
        for (from, to) in journal.into_iter().rev() {
            restored &= fs::rename(from, to).is_ok();
        }
        if !restored {
            return Err(io::Error::other(format!(
                "部分文件被占用，原文件已保留在 {}",
                backup.display()
            )));
        }
        let _ = fs::remove_dir(backup);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    fn fixture(value: &str) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        for relative in PAYLOAD {
            let path = root.path().join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, value).unwrap();
        }
        fs::write(root.path().join("portable.flag"), "").unwrap();
        root
    }

    #[test]
    fn replace_only_portable_payload_and_clean_completed_backup() {
        let old = fixture("old");
        let new = fixture("new");
        let user_file = old.path().join("my-song.flac");
        fs::write(&user_file, "keep").unwrap();
        fs::write(new.path().join("my-song.flac"), "unexpected").unwrap();
        swap_files(old.path(), new.path()).unwrap();
        for relative in PAYLOAD {
            assert_eq!(fs::read(old.path().join(relative)).unwrap(), b"new");
        }
        cleanup(old.path()).unwrap();
        assert!(!old.path().join(BACKUP).exists());
        assert_eq!(fs::read(user_file).unwrap(), b"keep");
    }

    #[test]
    fn locked_executable_rolls_back_every_previous_file() {
        let old = fixture("old");
        let new = fixture("new");
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(old.path().join("biubiu.exe"))
            .unwrap();
        assert!(swap_files(old.path(), new.path()).is_err());
        drop(lock);
        for relative in PAYLOAD {
            assert_eq!(fs::read(old.path().join(relative)).unwrap(), b"old");
        }
        assert!(!old.path().join(BACKUP).exists());
    }

    #[test]
    fn incomplete_package_and_unfinished_backup_are_not_overwritten() {
        let old = fixture("old");
        let new = fixture("new");
        fs::remove_file(new.path().join("portable.flag")).unwrap();
        assert!(swap_files(old.path(), new.path()).is_err());
        assert_eq!(fs::read(old.path().join("biubiu.exe")).unwrap(), b"old");
        let backup = old.path().join(BACKUP);
        fs::create_dir(&backup).unwrap();
        fs::write(backup.join("biubiu.exe"), "unrestored").unwrap();
        assert!(cleanup(old.path()).is_err());
        assert!(backup.join("biubiu.exe").exists());
    }
}
