use super::UpdateProgress;
use std::path::Path;
use std::process::Command;

#[cfg(windows)]
pub(super) mod portable;

// Keep the verified package accessible if the application lives on a read-only
// volume, or if the OS has no handler for the package.
pub(super) fn install(file: &Path) -> UpdateProgress {
    try_install(file).unwrap_or_else(|message| UpdateProgress::Manual {
        file_path: file.to_owned(),
        message,
    })
}

#[cfg(windows)]
fn setup_command(file: &Path, pid: u32) -> Command {
    let mut cmd = Command::new(file);
    // Tauri NSIS: passive progress, in-place update, relaunch on success.
    cmd.args(["/P", "/UPDATE", "/R"])
        .arg(format!("/BiuBiuWaitPid={pid}"));
    cmd
}

#[cfg(windows)]
fn try_install(file: &Path) -> Result<UpdateProgress, String> {
    let name = file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    if name.ends_with("-portable.zip") && super::is_portable() {
        portable::replace(file)
            .map_err(|e| format!("无法自动替换便携版，请退出后解压覆盖。{e}"))?;
    } else if name.ends_with("-setup.exe") && !super::is_portable() {
        setup_command(file, std::process::id())
            .spawn()
            .map_err(|e| format!("启动安装程序失败，请手动安装。{e}"))?;
    } else {
        return Err("安装包与当前运行方式不匹配，请重新检查更新".into());
    }
    Ok(UpdateProgress::Restarting)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn open_package(opener: &str, file: &Path) -> Result<UpdateProgress, String> {
    let status = Command::new(opener)
        .arg(file)
        .status()
        .map_err(|e| format!("无法打开系统安装程序。{e}"))?;
    if !status.success() {
        return Err("请使用系统安装工具打开已下载的安装包".into());
    }
    Ok(UpdateProgress::Opened)
}

#[cfg(target_os = "macos")]
fn try_install(file: &Path) -> Result<UpdateProgress, String> {
    if file
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("dmg"))
    {
        return open_package("/usr/bin/open", file);
    }
    std::env::current_exe()
        .and_then(|exe| replace_bundle(file, &exe))
        .map_err(|e| format!("无法自动更新，请解压后将 BiuBiu 拖入「应用程序」。{e}"))?;
    Ok(UpdateProgress::Restarting)
}

#[cfg(target_os = "macos")]
fn replace_bundle(archive: &Path, exe: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, io, os::unix::ffi::OsStrExt, os::unix::fs::PermissionsExt};

    let bundle = exe
        .ancestors()
        .nth(3)
        .filter(|dir| dir.ends_with("BiuBiu.app") && dir.join("Contents/MacOS/biubiu") == exe)
        .ok_or_else(|| io::Error::other("未从 BiuBiu.app 启动"))?;
    let parent = bundle
        .parent()
        .ok_or_else(|| io::Error::other("应用目录无效"))?;
    let stage = tempfile::tempdir_in(parent)?;
    let status = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(archive)
        .arg(stage.path())
        .status()?;
    let new = stage.path().join("BiuBiu.app");
    if !status.success() || !new.symlink_metadata()?.is_dir() {
        return Err(io::Error::other("解压应用失败"));
    }
    let binary = new.join("Contents/MacOS/biubiu").symlink_metadata()?;
    let id = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"])
        .arg(new.join("Contents/Info.plist"))
        .output()?;
    if !binary.is_file()
        || binary.permissions().mode() & 0o111 == 0
        || !id.status.success()
        || String::from_utf8_lossy(&id.stdout).trim() != "com.hitmickey.biubiu"
    {
        return Err(io::Error::other("应用包不完整或标识不匹配"));
    }

    let from = CString::new(new.as_os_str().as_bytes())?;
    let to = CString::new(bundle.as_os_str().as_bytes())?;
    // Both C strings live through this call. Exchange the two bundles atomically
    // on the same volume. On failure the original application remains in place.
    if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn try_install(file: &Path) -> Result<UpdateProgress, String> {
    if file
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("AppImage"))
    {
        replace_appimage(file).map_err(|e| format!("无法自动替换 AppImage，请手动更新。{e}"))?;
        Ok(UpdateProgress::Restarting)
    } else {
        open_package("xdg-open", file)
    }
}

#[cfg(target_os = "linux")]
fn replace_appimage(file: &Path) -> std::io::Result<()> {
    use std::{io, path::PathBuf};

    let appdir = std::env::var_os("APPDIR")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("未从 AppImage 启动"))?;
    let installed = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| io::Error::other("AppImage 路径无效"))?;
    if !std::env::current_exe()?.starts_with(appdir.canonicalize()?) {
        return Err(io::Error::other("无法确认当前 AppImage 的位置"));
    }
    replace_image_at(file, &installed)
}

#[cfg(target_os = "linux")]
fn replace_image_at(file: &Path, installed: &Path) -> std::io::Result<()> {
    use std::{
        fs,
        io::{self, Read},
        os::unix::fs::PermissionsExt,
    };
    let original = installed.symlink_metadata()?;
    if !original.is_file() {
        return Err(io::Error::other("请从 AppImage 文件直接运行"));
    }
    for path in [installed, file] {
        let mut header = [0; 11];
        fs::File::open(path)?.read_exact(&mut header)?;
        if &header[..4] != b"\x7fELF" || &header[8..] != b"AI\x02" {
            return Err(io::Error::other("无效的 AppImage 文件"));
        }
    }
    let parent = installed
        .parent()
        .ok_or_else(|| io::Error::other("AppImage 路径无效"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    io::copy(&mut fs::File::open(file)?, &mut tmp)?;
    tmp.as_file().set_permissions(fs::Permissions::from_mode(
        (original.permissions().mode() & 0o777) | 0o100,
    ))?;
    tmp.as_file().sync_all()?;
    tmp.persist(installed)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn setup_uses_passive_update_waits_for_current_pid_and_restarts_on_success() {
        let file = Path::new(r"C:\用户 目录\BiuBiu_2.1.4_x64-setup.exe");
        let command = setup_command(file, 4321);
        assert_eq!(command.get_program(), file);
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["/P", "/UPDATE", "/R", "/BiuBiuWaitPid=4321"]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn appimage_update_is_executable_and_rejects_invalid_replacements() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let installed = dir.path().join("BiuBiu.AppImage");
        let package = dir.path().join("new.AppImage");
        let old = b"\x7fELF1234AI\x02old";
        let new = b"\x7fELF1234AI\x02new";
        fs::write(&installed, old).unwrap();
        fs::write(&package, "invalid").unwrap();
        assert!(replace_image_at(&package, &installed).is_err());
        assert_eq!(fs::read(&installed).unwrap(), old);
        fs::write(&package, new).unwrap();
        replace_image_at(&package, &installed).unwrap();
        assert_eq!(fs::read(&installed).unwrap(), new);
        assert_ne!(
            installed.metadata().unwrap().permissions().mode() & 0o100,
            0
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_swaps_only_the_expected_application_bundle() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("BiuBiu.app/Contents/MacOS/biubiu");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, "old").unwrap();
        let bundle = dir.path().join("incoming/BiuBiu.app");
        let binary = bundle.join("Contents/MacOS/biubiu");
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(&binary, "new").unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
        for id in ["other.app", "com.hitmickey.biubiu"] {
            let archive = dir.path().join(format!("{id}.zip"));
            fs::write(bundle.join("Contents/Info.plist"),
                format!(r#"<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{id}</string></dict></plist>"#)).unwrap();
            assert!(Command::new("/usr/bin/ditto")
                .args(["-c", "-k", "--keepParent"])
                .arg(&bundle)
                .arg(&archive)
                .status()
                .unwrap()
                .success());
            let valid = id == "com.hitmickey.biubiu";
            assert_eq!(replace_bundle(&archive, &exe).is_ok(), valid);
            assert_eq!(
                fs::read_to_string(&exe).unwrap(),
                if valid { "new" } else { "old" }
            );
        }
    }
}
