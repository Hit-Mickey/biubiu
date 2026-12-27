use std::fs::File;
use std::os::fd::FromRawFd;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    AppHandle, Emitter, Manager, State, Wry,
};

use crate::{audio_engine::NativeAudioStateSnapshot, state::AppState};

pub(crate) mod status_lyrics;

static PLUGIN: OnceLock<PluginHandle<Wry>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
pub static BINARY_DIR: OnceLock<std::path::PathBuf> = OnceLock::new();
static FOREGROUND: AtomicBool = AtomicBool::new(true);
static FOREGROUND_EVENT: tokio::sync::Notify = tokio::sync::Notify::const_new();

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("handset")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hitmickey.biubiu", "HandsetPlugin")?;
            let _ = PLUGIN.set(handle);
            let _ = APP.set(app.clone());
            Ok(())
        })
        .build()
}

fn handle() -> Result<&'static PluginHandle<Wry>, String> {
    PLUGIN
        .get()
        .ok_or_else(|| "Android 服务尚未就绪".to_owned())
}

pub async fn call<T: DeserializeOwned>(name: &str, args: Value) -> Result<T, String> {
    handle()?
        .run_mobile_plugin_async(name, args)
        .await
        .map_err(|e| e.to_string())
}

pub fn create_window(app: &AppHandle, state: &Arc<AppState>) -> tauri::Result<()> {
    let state_copy = state.clone();
    tauri::async_runtime::spawn(async move {
        if let Ok(dir) = call::<String>("binaryDir", json!({})).await {
            let _ = BINARY_DIR.set(dir.into());
            state_copy
                .downloads
                .set_ffmpeg_path(state_copy.resolve_ffmpeg_path());
        }
    });
    tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .initialization_script(state.runtime_init_script("main"))
        .build()?;
    Ok(())
}

pub fn foreground() -> bool {
    FOREGROUND.load(Ordering::Acquire)
}

pub async fn wait_for_foreground() {
    while !foreground() {
        FOREGROUND_EVENT.notified().await;
    }
}

// Android MediaSession sends controls to the same engine and queue as the play bar.
#[no_mangle]
extern "system" fn Java_com_hitmickey_biubiu_PhoneControls_command(
    _env: *mut std::ffi::c_void,
    _class: *mut std::ffi::c_void,
    action: i32,
    value: i64,
) {
    if action == 0 {
        FOREGROUND.store(value != 0, Ordering::Release);
        if value != 0 {
            FOREGROUND_EVENT.notify_one();
        }
        return;
    }
    let Some(state) = APP.get().and_then(|app| app.try_state::<Arc<AppState>>()) else {
        return;
    };
    let audio = &state.audio;
    match action {
        1 => {
            let state = audio.get_state();
            if !state.is_playing && !state.is_loading {
                audio.dispatch_control("toggle");
            }
        }
        2 => audio.pause(),
        3 => audio.dispatch_control("next"),
        4 => audio.dispatch_control("prev"),
        5 => audio.seek(value.max(0) as f64 / 1000.0),
        _ => {}
    }
}

// Run the file lyrics worker even if the WebView is suspended. The UI receives
// the resulting value, so delayed events cannot accidentally toggle it twice.
#[no_mangle]
extern "system" fn Java_com_hitmickey_biubiu_PhoneControls_statusLyricsAction(
    _env: *mut std::ffi::c_void,
    _class: *mut std::ffi::c_void,
    enabled: u8,
    hide_translation: u8,
    needs_permission: u8,
) {
    // None asks the foreground UI to offer permission without changing the setting.
    let status = (needs_permission == 0).then_some(enabled != 0);
    if let Some(enabled) = status {
        status_lyrics::configure(enabled.then_some(hide_translation != 0));
    }
    if let Some(app) = APP.get() {
        let _ = app.emit_to("main", "android://status-lyrics", status);
    }
}

// Read the same mpv clock as the player without cloning track metadata or waking the WebView.
#[no_mangle]
extern "system" fn Java_com_hitmickey_biubiu_PhoneControls_positionMs(
    _env: *mut std::ffi::c_void,
    _class: *mut std::ffi::c_void,
) -> i64 {
    APP.get()
        .and_then(|app| app.try_state::<Arc<AppState>>())
        .map_or(0, |state| state.audio.position_ms() as i64)
}

#[tauri::command]
pub async fn android_status_lyrics_permission(request: bool) -> Result<bool, String> {
    call("statusLyricsPermission", json!({ "request": request })).await
}

#[tauri::command]
pub async fn android_status_lyrics(payload: Value) -> Result<(), String> {
    let style = match payload["kind"].as_str() {
        Some("style") => Some(Some(
            payload["style"]["hideTranslation"]
                .as_bool()
                .unwrap_or(false),
        )),
        Some("disable") => Some(None),
        _ => None,
    };
    call::<()>("statusLyrics", payload).await?;
    if let Some(value) = style {
        status_lyrics::configure(value);
    }
    Ok(())
}

pub fn sync_media(s: &NativeAudioStateSnapshot, mix: bool, buffering: bool) {
    use axum::body::Bytes;
    use base64::{engine::general_purpose::STANDARD, Engine};
    // MediaSession updates are complete snapshots. Keep only the latest while
    // Android's UI thread is busy. User controls still go directly to the engine.
    static MEDIA: OnceLock<tokio::sync::watch::Sender<(Value, Bytes)>> = OnceLock::new();
    let events = MEDIA.get_or_init(|| {
        let (tx, mut rx) = tokio::sync::watch::channel((Value::Null, Bytes::new()));
        tauri::async_runtime::spawn(async move {
            let mut sent_artwork = 0;
            while rx.changed().await.is_ok() {
                let (mut payload, image) = rx.borrow_and_update().clone();
                let key = payload["artworkKey"].as_u64().unwrap_or_default();
                // Do not transmit even the thumbnail on clock corrections or seeks.
                if key != sent_artwork && !image.is_empty() {
                    payload["artwork"] = Value::String(STANDARD.encode(&image));
                }
                let playing = payload["playing"].as_bool().unwrap_or(false);
                let id = payload["playId"]
                    .as_str()
                    .filter(|_| playing)
                    .map(str::to_owned);
                match call::<()>("syncMedia", payload).await {
                    Ok(()) => {
                        sent_artwork = key;
                        status_lyrics::playing(id);
                    }
                    Err(err) => eprintln!("[android] syncMedia: {err}"),
                }
            }
        });
        tx
    });
    let tags = s.file_tags.as_ref();
    let _ = events.send((
        json!({"playing":s.is_playing || s.is_loading, "buffering":buffering || s.is_loading,
        "title":s.title, "artist":s.artist, "mixWithOtherApps":mix,
        "album":tags.and_then(|t| t.album.as_deref()), "artworkKey":tags.map_or(0, |t| t.generation),
        "playId":s.play_id, "timeline":s.timeline, "duration":s.duration,
        "rate":s.rate, "hasTrack":!s.src.is_empty()}),
        tags.map(|t| t.thumbnail.clone()).unwrap_or_default(),
    ));
}

pub fn secret(operation: &str, value: &str) -> Result<String, String> {
    handle()?
        .run_mobile_plugin("credential", json!({"operation":operation,"value":value}))
        .map_err(|e| e.to_string())
}

pub fn open_document(uri: &str) -> Result<File, String> {
    let fd: i32 = handle()?
        .run_mobile_plugin("openDocument", json!({"uri":uri}))
        .map_err(|e| e.to_string())?;
    if fd < 0 {
        return Err("无法读取授权的音乐文件".into());
    }
    // The plugin detached this descriptor from its ParcelFileDescriptor. File owns it from here.
    Ok(unsafe { File::from_raw_fd(fd) })
}

pub async fn open_file(path: &Path, mime: &str) -> Result<(), String> {
    call("viewFile", json!({"path":path,"mime":mime})).await
}

#[tauri::command]
pub async fn dialog_select_directory(title: Option<String>) -> Result<Option<String>, String> {
    call("pickTree", json!({"title":title})).await
}

#[tauri::command]
pub async fn android_directory_names(uris: Vec<String>) -> Result<Value, String> {
    call("directoryNames", json!({ "uris": uris })).await
}

#[tauri::command]
pub async fn local_music_resolve(
    state: State<'_, Arc<AppState>>,
    ids: Vec<String>,
) -> Result<Value, String> {
    call(
        "scan",
        json!({"dirs":state.storage.get_local_music_dirs(),"ids":ids}),
    )
    .await
}

#[tauri::command]
pub async fn shell_show_file_in_folder(file_path: String) -> Result<bool, String> {
    call::<()>("viewFile", json!({"path":file_path}))
        .await
        .map(|()| true)
}

#[tauri::command]
pub async fn shell_open_directory(path: Option<String>) -> Result<bool, String> {
    call::<()>("browse", json!({"path": path}))
        .await
        .map(|()| true)
}

#[tauri::command]
pub async fn android_system_bars(color: String) -> Result<(), String> {
    call("systemBars", json!({ "color": color })).await
}

#[tauri::command]
pub async fn android_background() -> Result<(), String> {
    call("background", json!({})).await
}

#[tauri::command]
pub async fn android_export_file(
    app: AppHandle,
    name: String,
    mime: String,
    data: String,
) -> Result<bool, String> {
    use std::io::Write;
    let tmp = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
        let mut tmp = tempfile::NamedTempFile::new_in(cache).map_err(|e| e.to_string())?;
        let mut bytes = base64::read::DecoderReader::new(
            data.as_bytes(),
            &base64::engine::general_purpose::STANDARD,
        );
        std::io::copy(&mut bytes, tmp.as_file_mut()).map_err(|e| e.to_string())?;
        tmp.flush().map_err(|e| e.to_string())?;
        Ok(tmp)
    })
    .await
    .map_err(|e| e.to_string())??;
    call(
        "exportFile",
        json!({"path":tmp.path(),"name":name,"mime":mime}),
    )
    .await
}
