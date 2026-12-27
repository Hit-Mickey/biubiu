use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::{ACCEPT, USER_AGENT};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

use crate::state::AppState;
use crate::storage::StorageManager;

#[cfg(desktop)]
mod desktop;

const GITHUB_RELEASES_URL: &str = "https://api.github.com/repos/Hit-Mickey/biubiu/releases/latest";
const GITHUB_DOWNLOAD_BASE: &str = "https://github.com/Hit-Mickey/biubiu/releases/download/";

// The prefix applies only to the updater. Keep the GitHub URL itself intact
// for asset checks, including on an installer reused from the local cache.
fn github_prefix(storage: &StorageManager) -> Result<String, String> {
    let setting = storage
        .get_app_setting_string("githubProxyUrl")
        .unwrap_or_default();
    let value = setting.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let invalid = "GitHub 加速链接无效，请在代理设置中填写 HTTPS 加速前缀";
    let url = url::Url::parse(value).map_err(|_| invalid)?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !(url.scheme() == "https" || url.scheme() == "http" && local)
        || !value
            .split_once("://")
            .is_some_and(|(_, rest)| !rest.starts_with('/'))
        || value.contains(['\\', '?', '#'])
        || value.contains(char::is_whitespace)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid.into());
    }
    Ok(format!("{}/", url.as_str().trim_end_matches('/')))
}

fn github_get(client: &reqwest::Client, prefix: &str, url: &str) -> reqwest::RequestBuilder {
    client
        .get(format!("{prefix}{url}"))
        .header(USER_AGENT, format!("BiuBiu/{}", env!("CARGO_PKG_VERSION")))
}

#[derive(Debug, Default)]
pub struct UpdaterState {
    latest_version: Option<String>,
    asset: Option<GithubAsset>,
    pub progress: Option<UpdateProgress>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateReleaseInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckAppUpdateResult {
    pub is_update_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_published_releases: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadAppProgressInfo {
    pub total: u64,
    pub delta: u64,
    pub transferred: u64,
    pub percent: f64,
    pub bytes_per_second: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UpdateProgress {
    Downloading {
        progress: Option<DownloadAppProgressInfo>,
    },
    Installing,
    Restarting,
    Opened,
    #[cfg(desktop)]
    Manual {
        file_path: std::path::PathBuf,
        message: String,
    },
    Error {
        message: String,
    },
}

impl UpdaterState {
    fn active(&self) -> Option<&UpdateProgress> {
        self.progress.as_ref().filter(|progress| {
            matches!(
                progress,
                UpdateProgress::Downloading { .. }
                    | UpdateProgress::Installing
                    | UpdateProgress::Restarting
            )
        })
    }

    fn begin(&mut self, version: &str) -> Result<GithubAsset, String> {
        if self.active().is_some() {
            return Err("更新正在进行中".into());
        }
        if self.latest_version.as_deref() != Some(version) {
            return Err("发布版本已变更，请重新检查更新".into());
        }
        let asset = self
            .asset
            .clone()
            .ok_or("该正式版没有本系统和架构的安装包")?;
        verified_digest(&asset)?;
        self.progress = Some(UpdateProgress::Downloading { progress: None });
        Ok(asset)
    }
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
    size: u64,
}

pub async fn check_for_updates(state: &AppState) -> CheckAppUpdateResult {
    match fetch_latest_release(&state.storage, &state.http.plain_client()).await {
        Ok(Some(release)) => {
            let latest_clean = release.tag_name.trim().trim_start_matches('v').to_string();
            let is_newer = Version::parse(&latest_clean).is_ok_and(|v| {
                v.pre.is_empty()
                    && v > Version::parse(env!("CARGO_PKG_VERSION")).expect("Cargo version")
            });
            let asset = is_newer
                .then(|| {
                    select_platform_asset(
                        &release.assets,
                        std::env::consts::OS,
                        std::env::consts::ARCH,
                    )
                })
                .flatten()
                .cloned();
            {
                let mut u = state.updater.lock();
                if u.active().is_none() && u.asset != asset {
                    u.progress = None;
                }
                u.latest_version = Some(latest_clean.clone());
                u.asset = asset;
            }

            if is_newer {
                CheckAppUpdateResult {
                    is_update_available: true,
                    latest_version: Some(latest_clean),
                    release_notes: release.body,
                    no_published_releases: None,
                    error: None,
                }
            } else {
                CheckAppUpdateResult {
                    is_update_available: false,
                    latest_version: Some(latest_clean),
                    release_notes: None,
                    no_published_releases: None,
                    error: None,
                }
            }
        }
        Ok(None) => CheckAppUpdateResult {
            is_update_available: false,
            latest_version: None,
            release_notes: None,
            no_published_releases: Some(true),
            error: None,
        },
        Err(err) => CheckAppUpdateResult {
            is_update_available: false,
            latest_version: None,
            release_notes: None,
            no_published_releases: None,
            error: Some(err),
        },
    }
}

async fn fetch_latest_release(
    storage: &StorageManager,
    client: &reqwest::Client,
) -> Result<Option<GithubRelease>, String> {
    let prefix = github_prefix(storage)?;
    let resp = github_get(client, &prefix, GITHUB_RELEASES_URL)
        .header(ACCEPT, "application/vnd.github+json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("无法获取更新信息: {}", e.without_url()))?;

    if resp.status().as_u16() == 404 && prefix.is_empty() {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        return Err(if prefix.is_empty() {
            format!("GitHub API 返回 HTTP {status}")
        } else {
            format!("GitHub 加速服务返回 HTTP {status}，请确认加速链接支持 GitHub API")
        });
    }

    let mut release: GithubRelease = resp.json().await.map_err(|e| {
        if prefix.is_empty() {
            format!("解析发布信息失败: {e}")
        } else {
            "无法解析更新信息，请确认加速链接支持 GitHub API".to_string()
        }
    })?;
    if github_prefix(storage)? != prefix {
        return Err("GitHub 加速链接已变更，请重新检查更新".into());
    }
    if !prefix.is_empty() {
        // Some accelerators also rewrite browser_download_url in the JSON.
        for asset in &mut release.assets {
            if asset
                .browser_download_url
                .strip_prefix(&prefix)
                .is_some_and(|url| url.starts_with(GITHUB_DOWNLOAD_BASE))
            {
                asset.browser_download_url.drain(..prefix.len());
            }
        }
    }
    Ok((!release.draft && !release.prerelease).then_some(release))
}

fn is_portable() -> bool {
    cfg!(windows)
        && std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|dir| dir.join("portable.flag")))
            .is_some_and(|p| p.is_file())
}

pub fn uses_system_installer() -> bool {
    cfg!(target_os = "android")
        || (cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_none())
}

fn select_platform_asset<'a>(
    assets: &'a [GithubAsset],
    os: &str,
    arch: &str,
) -> Option<&'a GithubAsset> {
    if os == "android" {
        return assets
            .iter()
            .find(|asset| asset.name.to_ascii_lowercase().ends_with("_android.apk"));
    }
    let suffixes: &[&str] = match os {
        "windows" if is_portable() => &["-portable.zip"],
        "windows" => &["-setup.exe"],
        "macos" => &[".zip", ".dmg"],
        "linux" if std::env::var_os("APPIMAGE").is_some() => &[".appimage"],
        "linux" if Path::new("/etc/debian_version").exists() => &[".deb"],
        "linux" => &[".rpm"],
        _ => return None,
    };
    let aliases: &[&str] = match arch {
        "x86_64" => &["x64", "x86_64", "amd64"],
        "aarch64" => &["arm64", "aarch64"],
        _ => return None,
    };
    suffixes.iter().find_map(|suffix| {
        assets.iter().find(|asset| {
            let name = asset.name.to_ascii_lowercase();
            name.ends_with(suffix)
                && (*suffix != ".zip" || name.contains("_macos-"))
                && aliases.iter().any(|alias| {
                    name.match_indices(alias).any(|(index, token)| {
                        let after = &name[index + token.len()..];
                        !name[..index].ends_with(|c: char| c.is_ascii_alphanumeric())
                            && !after.starts_with(|c: char| c.is_ascii_alphanumeric())
                    })
                })
        })
    })
}

fn verified_digest(asset: &GithubAsset) -> Result<&str, String> {
    if asset.size == 0
        || Path::new(&asset.name).file_name().and_then(|n| n.to_str()) != Some(asset.name.as_str())
        || asset.browser_download_url.rsplit('/').next() != Some(asset.name.as_str())
        || !asset
            .name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !asset.browser_download_url.starts_with(GITHUB_DOWNLOAD_BASE)
    {
        return Err("安装包地址无效".into());
    }
    asset
        .digest
        .as_deref()
        .and_then(|s| s.strip_prefix("sha256:"))
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| "发布资源缺少 SHA-256 校验值".into())
}

fn report(app: &AppHandle, state: &AppState, progress: UpdateProgress) {
    state.updater.lock().progress = Some(progress.clone());
    let _ = app.emit("updater://progress", progress);
}

// Only this explicit user action can install an update. A check, progress event or
// recreated WebView must never launch an installer.
pub async fn download_and_install(
    app: AppHandle,
    state: Arc<AppState>,
    version: String,
) -> Result<UpdateProgress, String> {
    let asset = {
        let mut updater = state.updater.lock();
        if let Some(progress) = updater.active() {
            return Ok(progress.clone());
        }
        updater.begin(&version)?
    };

    let result = prepare_update(&app, &state, &asset)
        .await
        .unwrap_or_else(|message| UpdateProgress::Error { message });
    report(&app, &state, result.clone());
    #[cfg(desktop)]
    if matches!(result, UpdateProgress::Restarting) {
        #[cfg(windows)]
        if asset.name.to_ascii_lowercase().ends_with("-setup.exe") {
            // NSIS waits for this process, then starts the installed version.
            crate::window_mgr::request_quit(&app, &state);
            return Ok(result);
        }
        crate::window_mgr::request_restart(&app, &state);
    }
    Ok(result)
}

fn matches_asset(file: &Path, asset: &GithubAsset) -> bool {
    let Ok(expected) = verified_digest(asset) else {
        return false;
    };
    let Ok(metadata) = file.symlink_metadata() else {
        return false;
    };
    if !metadata.is_file() || metadata.len() != asset.size {
        return false;
    }
    let Ok(mut source) = std::fs::File::open(file) else {
        return false;
    };
    let mut hash = Sha256::new();
    std::io::copy(&mut source, &mut hash).is_ok_and(|len| len == asset.size)
        && expected.eq_ignore_ascii_case(&hex::encode(hash.finalize()))
}

async fn verify_file(file: &Path, asset: &GithubAsset) -> Result<bool, String> {
    let file = file.to_owned();
    let asset = asset.clone();
    tokio::task::spawn_blocking(move || matches_asset(&file, &asset))
        .await
        .map_err(|e| format!("校验安装包失败: {e}"))
}

async fn prepare_update(
    app: &AppHandle,
    state: &AppState,
    asset: &GithubAsset,
) -> Result<UpdateProgress, String> {
    #[cfg(target_os = "android")]
    let update_dir = state.data_dir.join("files").join("updates");
    #[cfg(desktop)]
    let update_dir = state.data_dir.join("updates");
    tokio::fs::create_dir_all(&update_dir)
        .await
        .map_err(|e| e.to_string())?;
    let dest = update_dir.join(&asset.name);

    // Reopening a cancelled system installer can reuse a verified local package.
    if !verify_file(&dest, asset).await? {
        stream_installer(app, state, asset, &dest).await?;
        if !verify_file(&dest, asset).await? {
            return Err("安装包校验失败，请重试".into());
        }
    }
    #[cfg(target_os = "android")]
    if !crate::android::foreground() {
        // Do not launch an activity over another app. Resume the same user-initiated
        // update when BiuBiu returns to the foreground, without polling.
        crate::android::wait_for_foreground().await;
        if !verify_file(&dest, asset).await? {
            return Err("安装包校验失败，请重试".into());
        }
    }
    if state.updater.lock().asset.as_ref() != Some(asset) {
        return Err("发布版本已变更，请重新下载".into());
    }
    if state.is_quitting.load(Ordering::SeqCst) {
        return Err("应用正在退出，已取消安装".into());
    }
    report(app, state, UpdateProgress::Installing);
    #[cfg(target_os = "android")]
    {
        state.audio.save_progress();
        state.http.save_cookies();
        crate::android::open_file(&dest, "application/vnd.android.package-archive").await?;
        Ok(UpdateProgress::Opened)
    }
    #[cfg(desktop)]
    {
        if uses_system_installer() {
            state.audio.save_progress();
            state.http.save_cookies();
        }
        tokio::task::spawn_blocking(move || desktop::install(&dest))
            .await
            .map_err(|e| format!("启动更新失败: {e}"))
    }
}

async fn stream_installer(
    app: &AppHandle,
    state: &AppState,
    asset: &GithubAsset,
    dest: &Path,
) -> Result<(), String> {
    let expected = verified_digest(asset)?;
    let update_dir = dest.parent().ok_or("安装包路径无效")?;

    let prefix = github_prefix(&state.storage)?;
    let resp = github_get(
        &state.http.plain_client(),
        &prefix,
        &asset.browser_download_url,
    )
    .send()
    .await
    .map_err(|e| format!("下载更新失败: {}", e.without_url()))?;

    if !resp.status().is_success() {
        return Err(format!("下载更新返回 HTTP {}", resp.status().as_u16()));
    }

    let total = asset.size;
    let tmp = tempfile::NamedTempFile::new_in(update_dir).map_err(|e| e.to_string())?;
    let (file, temp_path) = tmp.into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut hash = Sha256::new();
    let mut stream = resp.bytes_stream();

    let started = Instant::now();
    let mut last_emit = Instant::now();
    let mut transferred = 0u64;
    let mut delta_acc = 0u64;

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("读取更新流失败: {e}"))?;
        if bytes.len() as u64 > total - transferred {
            return Err("安装包大小超过发布记录，请重新下载".into());
        }
        hash.update(&bytes);
        file.write_all(&bytes)
            .await
            .map_err(|e| format!("写入更新文件失败: {e}"))?;
        let n = bytes.len() as u64;
        transferred += n;
        delta_acc += n;

        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            let elapsed_secs = started.elapsed().as_secs_f64().max(0.001);
            let bps = (transferred as f64 / elapsed_secs) as u64;
            let percent = (transferred as f64 / total as f64) * 100.0;
            report(
                app,
                state,
                UpdateProgress::Downloading {
                    progress: Some(DownloadAppProgressInfo {
                        total,
                        delta: delta_acc,
                        transferred,
                        percent,
                        bytes_per_second: bps,
                    }),
                },
            );
            delta_acc = 0;
        }
    }

    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    if transferred != total || !expected.eq_ignore_ascii_case(&hex::encode(hash.finalize())) {
        return Err("安装包大小或 SHA-256 校验失败，请重新下载".into());
    }
    temp_path.persist(dest).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn start_background_update_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        #[cfg(windows)]
        if is_portable() {
            let _ = tokio::task::spawn_blocking(desktop::portable::cleanup_previous).await;
        }
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        loop {
            interval.tick().await;
            let state = app.state::<Arc<AppState>>();
            let res = check_for_updates(state.inner()).await;
            if res.is_update_available {
                let _ = app.emit(
                    "updater://available",
                    AppUpdateReleaseInfo {
                        latest_version: res.latest_version,
                        release_notes: res.release_notes,
                    },
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn asset(name: &str) -> GithubAsset {
        GithubAsset {
            name: name.into(),
            browser_download_url: format!(
                "https://github.com/Hit-Mickey/biubiu/releases/download/v2.0.0/{name}"
            ),
            size: 4,
            digest: Some(format!("sha256:{}", hex::encode(Sha256::digest(b"test")))),
        }
    }

    fn set_prefix(db: &StorageManager, value: &str) {
        db.store_set(
            "app-settings",
            serde_json::json!({"appSettings":{"githubProxyUrl":value}}),
        )
        .unwrap();
    }

    #[test]
    fn update_proxy_is_optional_and_rejects_invalid_or_unsafe_prefixes() {
        let dir = tempfile::tempdir().unwrap();
        let db = StorageManager::new(dir.path().into()).unwrap();
        let client = reqwest::Client::new();
        let release_url = || {
            github_get(&client, &github_prefix(&db).unwrap(), GITHUB_RELEASES_URL)
                .build()
                .unwrap()
                .url()
                .to_string()
        };
        assert_eq!(release_url(), GITHUB_RELEASES_URL);
        for value in [
            "https://mirror.example/proxy",
            "  https://mirror.example/proxy/// ",
        ] {
            set_prefix(&db, value);
            assert_eq!(
                release_url(),
                format!("https://mirror.example/proxy/{GITHUB_RELEASES_URL}")
            );
        }
        set_prefix(&db, " ");
        assert_eq!(release_url(), GITHUB_RELEASES_URL);
        for invalid in [
            "mirror.example",
            "https://",
            "file:///proxy",
            "http://mirror.example",
            "https://user:password@mirror.example",
            "https://mirror.example/?url=",
            "https://mirror.example/#hash",
        ] {
            set_prefix(&db, invalid);
            assert!(github_prefix(&db).is_err(), "{invalid}");
        }
    }

    #[tokio::test]
    async fn update_proxy_routes_checks_and_downloads_without_rewriting_the_verified_origin() {
        use axum::{routing::get, Json, Router};

        let dir = tempfile::tempdir().unwrap();
        let db = StorageManager::new(dir.path().into()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let prefix = format!("http://{}/proxy", listener.local_addr().unwrap());
        set_prefix(&db, &prefix);
        let expected = asset("BiuBiu_2.0.0_android.apk");
        let download = &expected.browser_download_url;
        let assets = [
            download.clone(),
            format!("{prefix}/{download}"),
            format!("{prefix}/https://other.example/{}", expected.name),
        ]
        .map(|url| {
            serde_json::json!({
                "name": expected.name, "size": expected.size, "digest": expected.digest,
                "browser_download_url": url
            })
        });
        let manifest = serde_json::json!({
            "tag_name":"v2.0.0", "draft":false, "prerelease":false, "assets": assets
        });
        let router = Router::new()
            .route(
                &format!("/proxy/{GITHUB_RELEASES_URL}"),
                get(move || async move { Json(manifest) }),
            )
            .route(&format!("/proxy/{download}"), get(|| async { "test" }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let release = fetch_latest_release(&db, &client).await.unwrap().unwrap();
        assert_eq!(release.assets[0], expected);
        assert_eq!(release.assets[1], expected);
        assert!(verified_digest(&release.assets[2]).is_err());
        let data = github_get(
            &client,
            &github_prefix(&db).unwrap(),
            &release.assets[1].browser_download_url,
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
        assert_eq!(
            hex::encode(Sha256::digest(data)),
            verified_digest(&expected).unwrap()
        );
        set_prefix(&db, &format!("{prefix}/unsupported"));
        assert!(fetch_latest_release(&db, &client)
            .await
            .unwrap_err()
            .contains("GitHub API"));
        server.abort();
    }

    #[test]
    fn installers_match_architecture_and_require_a_digest() {
        let assets = [
            asset("BiuBiu_arm64-setup.exe"),
            asset("BiuBiu_x64-setup.exe"),
            asset("BiuBiu_arm64.dmg"),
            asset("BiuBiu_2.0.0_android-test.apk"),
            asset("BiuBiu_2.0.0_android.apk"),
        ];
        assert_eq!(
            select_platform_asset(&assets, "windows", "x86_64"),
            Some(&assets[1])
        );
        assert_eq!(
            select_platform_asset(&assets, "macos", "aarch64"),
            Some(&assets[2])
        );
        assert_eq!(
            select_platform_asset(&assets, "android", "aarch64"),
            Some(&assets[4])
        );
        assert_eq!(
            select_platform_asset(&assets, "android", "x86_64"),
            Some(&assets[4])
        );
        assert!(select_platform_asset(&assets[..4], "android", "aarch64").is_none());
        assert!(select_platform_asset(&assets, "macos", "x86_64").is_none());
        assert!(verified_digest(&assets[1]).is_ok());
        let mut invalid = assets[1].clone();
        invalid.digest = None;
        assert!(verified_digest(&invalid).is_err());
    }

    #[test]
    fn macos_prefers_application_zip_and_never_uses_windows_portable() {
        let assets = [
            asset("BiuBiu_2.0.0_windows-x64-portable.zip"),
            asset("BiuBiu_2.0.0_x64.dmg"),
            asset("BiuBiu_2.0.0_macos-arm64.zip"),
            asset("BiuBiu_2.0.0_macos-x64.zip"),
        ];
        assert!(select_platform_asset(&assets[..1], "macos", "x86_64").is_none());
        assert_eq!(
            select_platform_asset(&assets, "macos", "x86_64"),
            Some(&assets[3])
        );
        assert_eq!(
            select_platform_asset(&assets, "macos", "aarch64"),
            Some(&assets[2])
        );
    }

    #[test]
    fn update_requires_matching_version_and_only_one_active_install() {
        let mut state = UpdaterState {
            latest_version: Some("2.0.0".into()),
            asset: Some(asset("BiuBiu_x64-setup.exe")),
            ..Default::default()
        };
        assert!(state.begin("1.0.0").is_err());
        assert!(state.progress.is_none());
        state.begin("2.0.0").unwrap();
        assert!(state.begin("2.0.0").is_err());
        for progress in [UpdateProgress::Installing, UpdateProgress::Restarting] {
            state.progress = Some(progress);
            assert!(state.begin("2.0.0").is_err());
        }
        state.progress = Some(UpdateProgress::Opened);
        assert!(state.begin("2.0.0").is_ok());
        state.progress = Some(UpdateProgress::Error {
            message: "failed".into(),
        });
        assert!(state.begin("2.0.0").is_ok());
    }

    #[test]
    fn cached_installer_has_to_pass_size_hash_and_origin_checks_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut package = asset("BiuBiu_2.0.0_android.apk");
        let file = dir.path().join(&package.name);
        assert!(!matches_asset(&file, &package));
        std::fs::write(&file, b"test").unwrap();
        assert!(matches_asset(&file, &package));
        std::fs::write(&file, b"fake").unwrap();
        assert!(!matches_asset(&file, &package));
        std::fs::write(&file, b"test").unwrap();
        package.size += 1;
        assert!(!matches_asset(&file, &package));
        package.size -= 1;
        package.browser_download_url = "https://example.org/BiuBiu_2.0.0_android.apk".into();
        assert!(!matches_asset(&file, &package));
    }
}
