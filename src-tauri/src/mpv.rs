//! Minimal client.h / stream_cb.h bindings. A player and its handle live entirely
//! on a playback worker. Only the read-only stream callbacks run on mpv threads.
use std::ffi::{c_char, c_int, c_ulong, c_void, CStr, CString};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use libloading::Library;
use parking_lot::Mutex;

type Handle = *mut c_void;
type Open = unsafe extern "C" fn(Handle, *mut c_char, *mut StreamInfo) -> c_int;
type SetString = unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int;

#[repr(C)]
struct StreamInfo {
    cookie: Handle,
    read: unsafe extern "C" fn(Handle, *mut u8, u64) -> i64,
    seek: Option<unsafe extern "C" fn(Handle, i64) -> i64>,
    size: unsafe extern "C" fn(Handle) -> i64,
    close: unsafe extern "C" fn(Handle),
    cancel: Option<unsafe extern "C" fn(Handle)>,
}

#[repr(C)]
struct RawEvent {
    id: c_int,
    error: c_int,
    userdata: u64,
    data: Handle,
}

// Only the stable prefix of mpv_event_end_file is needed (API 1 and 2).
#[repr(C)]
struct EndFile {
    reason: c_int,
    error: c_int,
}

struct Api {
    _library: Library,
    create: unsafe extern "C" fn() -> Handle,
    initialize: unsafe extern "C" fn(Handle) -> c_int,
    destroy: unsafe extern "C" fn(Handle),
    error: unsafe extern "C" fn(c_int) -> *const c_char,
    option: SetString,
    set: SetString,
    get: unsafe extern "C" fn(Handle, *const c_char, c_int, Handle) -> c_int,
    command: unsafe extern "C" fn(Handle, *const *const c_char) -> c_int,
    wait: unsafe extern "C" fn(Handle, f64) -> *const RawEvent,
    add_stream: unsafe extern "C" fn(Handle, *const c_char, Handle, Open) -> c_int,
}

fn library(_app: Option<&tauri::AppHandle>) -> Result<Library, String> {
    // Never search the current working directory for DLLs.
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let paths = {
        use tauri::Manager;
        let name = if cfg!(windows) {
            "libmpv-2.dll"
        } else {
            "libmpv.dylib"
        };
        let dir = _app
            .and_then(|a| a.path().resource_dir().ok())
            .map(|base| base.join("resources/mpv"))
            .or_else(|| {
                cfg!(any(debug_assertions, test))
                    .then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/mpv"))
            })
            .ok_or("无法定位 libmpv 目录")?;
        [dir.join(name)]
    };
    #[cfg(target_os = "android")]
    let paths = [crate::android::BINARY_DIR
        .get()
        .map(|p| p.join("libmpv.so"))
        .unwrap_or_else(|| PathBuf::from("libmpv.so"))];
    #[cfg(target_os = "linux")]
    let paths = [PathBuf::from("libmpv.so.2"), PathBuf::from("libmpv.so.1")];
    let mut error = String::new();
    for path in paths {
        // SAFETY: an app-bundled library or a Linux system SONAME. Api keeps
        // the library alive for as long as any function pointer can be used.
        match unsafe { Library::new(path) } {
            Ok(lib) => return Ok(lib),
            Err(e) => error = e.to_string(),
        }
    }
    Err(format!(
        "无法加载 libmpv，请检查安装文件或系统 libmpv 依赖 ({error})"
    ))
}

impl Api {
    fn load(app: Option<&tauri::AppHandle>) -> Result<Self, String> {
        let lib = library(app)?;
        // SAFETY: the signatures below match libmpv's public C client ABI.
        // stream_cb_info includes cancel_fn from 1.106 onwards.
        unsafe {
            macro_rules! symbol {
                ($name:literal) => {
                    *lib.get($name.to_bytes_with_nul())
                        .map_err(|e| format!("libmpv API: {e}"))?
                };
            }
            let version: unsafe extern "C" fn() -> c_ulong = symbol!(c"mpv_client_api_version");
            if !((1 << 16) + 106..3 << 16).contains(&version()) {
                return Err("libmpv 客户端 API 版本不兼容".into());
            }
            Ok(Self {
                create: symbol!(c"mpv_create"),
                initialize: symbol!(c"mpv_initialize"),
                destroy: symbol!(c"mpv_terminate_destroy"),
                error: symbol!(c"mpv_error_string"),
                option: symbol!(c"mpv_set_option_string"),
                set: symbol!(c"mpv_set_property_string"),
                get: symbol!(c"mpv_get_property"),
                command: symbol!(c"mpv_command"),
                wait: symbol!(c"mpv_wait_event"),
                add_stream: symbol!(c"mpv_stream_cb_add_ro"),
                _library: lib,
            })
        }
    }

    fn check(&self, code: c_int, action: &str) -> Result<(), String> {
        if code >= 0 {
            return Ok(());
        }
        // mpv_error_string returns static storage.
        let reason = unsafe { CStr::from_ptr((self.error)(code)) };
        Err(format!("mpv {action}: {}", reason.to_string_lossy()))
    }
}

pub trait ReadSeek: Read + Seek + Send {}
impl<T: Read + Seek + Send> ReadSeek for T {}

pub struct Input {
    reader: Mutex<Box<dyn ReadSeek>>,
    length: Option<u64>,
    webdav: bool,
    opened: AtomicBool,
    error: Mutex<Option<String>>,
}

impl Input {
    pub fn new(reader: impl ReadSeek + 'static, length: Option<u64>) -> Self {
        Self {
            reader: Mutex::new(Box::new(reader)),
            length,
            webdav: false,
            opened: AtomicBool::new(false),
            error: Mutex::new(None),
        }
    }
    pub fn file(file: std::fs::File) -> Self {
        let length = file.metadata().ok().map(|m| m.len()).filter(|n| *n > 0);
        Self::new(file, length)
    }

    pub fn webdav(reader: crate::webdav::playback::Reader) -> Self {
        let length = reader.byte_len();
        Self {
            webdav: true,
            ..Self::new(reader, length)
        }
    }
}

// SAFETY for the callbacks: the shared Input address remains stable until
// mpv_terminate_destroy returns. No callback invokes any mpv client API.
unsafe extern "C" fn open(cookie: Handle, uri: *mut c_char, info: *mut StreamInfo) -> c_int {
    let source = &*cookie.cast::<Input>();
    if CStr::from_ptr(uri) != c"biubiu://track" || source.opened.swap(true, Ordering::AcqRel) {
        return -13; // MPV_ERROR_LOADING_FAILED
    }
    info.write(StreamInfo {
        cookie,
        read,
        seek: source
            .length
            .map(|_| seek as unsafe extern "C" fn(_, _) -> _),
        size,
        close,
        cancel: None,
    });
    0
}

unsafe extern "C" fn read(cookie: Handle, buffer: *mut u8, len: u64) -> i64 {
    let source = &*cookie.cast::<Input>();
    if len == 0 {
        return 0;
    }
    // Short reads are permitted. Bound the size of the borrowed output slice.
    let bytes = std::slice::from_raw_parts_mut(buffer, len.min(128 * 1024) as usize);
    match source.reader.lock().read(bytes) {
        Ok(n) => n as i64,
        Err(e) => {
            *source.error.lock() = Some(format!("音频读取中断: {e}"));
            -1
        }
    }
}

unsafe extern "C" fn seek(cookie: Handle, position: i64) -> i64 {
    let source = &*cookie.cast::<Input>();
    if position < 0 {
        return -1;
    }
    source
        .reader
        .lock()
        .seek(SeekFrom::Start(position as u64))
        .map_or(-1, |n| n as i64)
}

unsafe extern "C" fn size(cookie: Handle) -> i64 {
    let source = &*cookie.cast::<Input>();
    source.length.map_or(-18, |n| n as i64) // MPV_ERROR_UNSUPPORTED
}

unsafe extern "C" fn close(_cookie: Handle) {
    // Player owns the reader. mpv can still report a read error after close.
}

pub enum Event {
    Tick,
    Restart,
    End,
}

pub struct Player {
    api: &'static Api,
    handle: Handle,
    input: Arc<Input>,
}

impl Drop for Player {
    fn drop(&mut self) {
        // This joins mpv's internal workers before dropping the stream cookie.
        unsafe { (self.api.destroy)(self.handle) }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub struct Controls {
    pub volume: f32,
    pub muted: bool,
    pub rate: f32,
    pub paused: bool,
}

impl Player {
    pub fn start(
        app: Option<&tauri::AppHandle>,
        input: Input,
        offset: f64,
        controls: Controls,
    ) -> Result<Self, String> {
        static API: OnceLock<Api> = OnceLock::new();
        if API.get().is_none() {
            let _ = API.set(Api::load(app)?);
        }
        let api = API.get().unwrap();
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return Err("无法创建 mpv 播放器".into());
        }
        let player = Self {
            api,
            handle,
            input: Arc::new(input),
        };
        for (name, value) in [
            (c"config", c"no"),
            (c"terminal", c"no"),
            (c"load-scripts", c"no"),
            (c"vid", c"no"),
            (c"sid", c"no"),
            (c"audio-display", c"no"),
            (c"sub-auto", c"no"),
            (c"audio-file-auto", c"no"),
            (c"access-references", c"no"),
            (c"idle", c"yes"),
            (c"demuxer-max-back-bytes", c"256KiB"),
            (c"audio-channels", c"stereo"),
            #[cfg(all(target_os = "android", not(test)))]
            (c"ao", c"opensles"),
            #[cfg(test)]
            (c"ao", c"null"),
        ] {
            player.option(name, value)?;
        }
        if player.input.webdav {
            // A bounded packet queue covers short outages. Do not delay first
            // sound or seek, and resume automatically after an underrun.
            player.option(c"cache", c"yes")?;
            player.option(c"cache-secs", c"10")?;
            player.option(c"demuxer-max-bytes", c"3MiB")?;
            player.option(c"cache-pause", c"yes")?;
            player.option(c"cache-pause-initial", c"no")?;
            player.option(c"cache-pause-wait", c"1")?;
        } else {
            player.option(c"cache", c"no")?;
            player.option(c"demuxer-readahead-secs", c"1")?;
            player.option(c"demuxer-max-bytes", c"1MiB")?;
        }
        if offset > 0.0 && player.input.length.is_some() {
            player.option(c"start", &CString::new(format!("{offset:.3}")).unwrap())?;
        }
        unsafe {
            api.check((api.initialize)(handle), "初始化")?;
            let cookie = Arc::as_ptr(&player.input).cast_mut().cast();
            api.check(
                (api.add_stream)(handle, c"biubiu".as_ptr(), cookie, open),
                "注册音频流",
            )?;
        }
        player.controls(None, controls)?;
        // The command contains neither user-provided filenames nor credentials.
        player.command(&[c"loadfile", c"biubiu://track", c"replace"])?;
        Ok(player)
    }

    fn option(&self, name: &CStr, value: &CStr) -> Result<(), String> {
        let code = unsafe { (self.api.option)(self.handle, name.as_ptr(), value.as_ptr()) };
        if code == -5 && name == c"load-scripts" {
            // The audio-only mobile and macOS builds omit script support.
            return Ok(());
        }
        self.api.check(code, &name.to_string_lossy())
    }

    fn command(&self, args: &[&CStr]) -> Result<(), String> {
        let mut argv: Vec<_> = args.iter().map(|v| v.as_ptr()).collect();
        argv.push(std::ptr::null());
        let code = unsafe { (self.api.command)(self.handle, argv.as_ptr()) };
        self.api.check(code, &args[0].to_string_lossy())
    }

    fn set(&self, name: &CStr, value: &str) -> Result<(), String> {
        let value = CString::new(value).map_err(|e| e.to_string())?;
        let code = unsafe { (self.api.set)(self.handle, name.as_ptr(), value.as_ptr()) };
        self.api.check(code, &name.to_string_lossy())
    }

    pub fn controls(&self, previous: Option<Controls>, next: Controls) -> Result<(), String> {
        if previous.is_none_or(|p| p.volume != next.volume) {
            self.set(c"volume", &(next.volume * 100.0).to_string())?;
        }
        if previous.is_none_or(|p| p.muted != next.muted) {
            self.set(c"mute", if next.muted { "yes" } else { "no" })?;
        }
        if previous.is_none_or(|p| p.rate != next.rate) {
            self.set(c"speed", &next.rate.to_string())?;
        }
        if previous.is_none_or(|p| p.paused != next.paused) {
            self.set(c"pause", if next.paused { "yes" } else { "no" })?;
        }
        Ok(())
    }

    pub fn seek(&self, seconds: f64) -> Result<(), String> {
        let target = CString::new(format!("{seconds:.3}")).unwrap();
        self.command(&[c"seek", &target, c"absolute+exact"])
    }

    fn number(&self, name: &CStr) -> Option<f64> {
        let mut value = 0.0f64;
        // MPV_FORMAT_DOUBLE writes one f64 into caller-owned storage.
        let result = unsafe {
            (self.api.get)(
                self.handle,
                name.as_ptr(),
                5,
                std::ptr::from_mut(&mut value).cast(),
            )
        };
        (result >= 0 && value.is_finite()).then_some(value.max(0.0))
    }

    pub fn position(&self) -> Option<f64> {
        self.number(c"time-pos")
    }
    pub fn duration(&self) -> Option<f64> {
        self.number(c"duration")
    }

    pub fn poll(&self) -> Result<Event, String> {
        // Event data is owned by mpv and valid until the next wait_event.
        let event = unsafe { &*(self.api.wait)(self.handle, 0.04) };
        match event.id {
            1 => Err("mpv 已关闭".into()),
            7 => {
                if let Some(error) = self.input.error.lock().take() {
                    return Err(error);
                }
                let end = unsafe { &*event.data.cast::<EndFile>() };
                self.api.check(end.error, "播放失败")?;
                if end.reason == 0 {
                    Ok(Event::End)
                } else {
                    Err("音频播放意外终止".into())
                }
            }
            21 => Ok(Event::Restart),
            _ => Ok(Event::Tick),
        }
    }
}

#[cfg(test)]
pub(crate) fn silent_wav(sample_rate: u32, seconds: u32) -> Vec<u8> {
    let mut wav = Vec::<u8>::from(*b"RIFF");
    let bytes = sample_rate * 2 * seconds;
    wav.extend((bytes + 36).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav.extend(sample_rate.to_le_bytes());
    wav.extend((sample_rate * 2).to_le_bytes());
    wav.extend(b"\x02\0\x10\0data");
    wav.extend(bytes.to_le_bytes());
    wav.resize(44 + bytes as usize, 0);
    wav
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::{Duration, Instant};

    fn wav() -> Vec<u8> {
        silent_wav(8000, 3)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "Requires a prepared libmpv runtime. Uses only a loopback server."]
    async fn mpv_resumes_short_http_reads_and_seeks() {
        use axum::{
            http::{HeaderMap, StatusCode},
            routing::get,
            Router,
        };
        use std::sync::atomic::AtomicUsize;
        let requests = Arc::new(AtomicUsize::new(0));
        let seen = requests.clone();
        let router = Router::new().route(
            "/track",
            get(move |headers: HeaderMap| {
                let request = seen.fetch_add(1, Ordering::Relaxed);
                async move {
                    let data = wav();
                    let offset: usize = headers["range"]
                        .to_str()
                        .unwrap()
                        .trim_start_matches("bytes=")
                        .trim_end_matches('-')
                        .parse()
                        .unwrap();
                    // Interrupt the first response and expose the true file size.
                    let end = if request == 0 { 8192 } else { data.len() };
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [(
                            "content-range",
                            format!("bytes {offset}-{}/{}", end - 1, data.len()),
                        )],
                        data[offset..end].to_vec(),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/track", listener.local_addr().unwrap());
        let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
        tokio::task::spawn_blocking(move || {
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .build()
                .unwrap();
            let stream =
                crate::http_audio::HttpAudio::open(client, url, Default::default()).unwrap();
            let size = stream.byte_len();
            let player = Player::start(
                None,
                Input::new(stream, size),
                0.0,
                Controls {
                    volume: 0.0,
                    muted: true,
                    rate: 1.0,
                    paused: true,
                },
            )
            .unwrap();
            restart(&player);
            player.seek(2.5).unwrap();
            restart(&player);
            assert!((player.position().unwrap() - 2.5).abs() < 0.04);
            assert!(requests.load(Ordering::Relaxed) >= 2);
        })
        .await
        .unwrap();
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "Requires a prepared libmpv runtime. Uses a local WebDAV fixture and null output."]
    async fn mpv_plays_prefetched_webdav_after_restart_and_cache_clear() {
        use crate::audio_engine::{AudioEngineHandle, PlayRequest};
        use crate::bili_http::BiliHttpClient;
        use crate::storage::StorageManager;
        use crate::webdav::library::{track_version, WebDavManager};
        use axum::{routing::get, Router};
        use std::sync::atomic::AtomicUsize;
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        let router = Router::new().route(
            "/test.wav",
            get(move || {
                counter.fetch_add(1, Ordering::Relaxed);
                async {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    wav()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        tokio::task::spawn_blocking(move || {
            let root = tempfile::tempdir().unwrap();
            let db = Arc::new(StorageManager::new(root.path().into()).unwrap());
            let track = serde_json::json!({
                "id": "id", "title": "silent", "filename": "test.wav", "path": "/test.wav",
                "folder": "", "size": wav().len(), "format": "wav"
            });
            db.write_json("webdav", &serde_json::json!({
                "preferences": {"cacheAudio": true},
                "lists": [{
                    "id": "list", "name": "test", "url": url, "username": "", "directory": "",
                    "includeSubdirectories": false, "lazyMetadata": true,
                    "removeRemoteFiles": false, "tracks": [track]
                }]
            })).unwrap();
            let queue = serde_json::json!({
                "list": [{"id":"id","type":"audio","title":"silent","source":"webdav","webDavListId":"list"}],
                "playId":"id","playMode":2,"shouldKeepPagesOrderInRandomPlayMode":true
            });
            for (scenario, expected) in [("cold", 1), ("restart", 1), ("clear+prefetch", 2)] {
                let http = Arc::new(BiliHttpClient::new(root.path().into(), Default::default()).unwrap());
                let dav = Arc::new(WebDavManager::new(db.clone(), http.clone()));
                if scenario == "clear+prefetch" {
                    dav.clear_cache().unwrap();
                }
                let engine = AudioEngineHandle::new(http, dav.clone(), db.clone(), PathBuf::new());
                if scenario != "cold" {
                    engine.sync_queue(serde_json::from_value(queue.clone()).unwrap());
                }
                if scenario == "clear+prefetch" {
                    let until = Instant::now() + Duration::from_secs(3);
                    while requests.load(Ordering::Relaxed) < expected && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    assert_eq!(requests.load(Ordering::Relaxed), expected);
                    std::thread::sleep(Duration::from_millis(150));
                }
                let click = Instant::now();
                let state = engine.play(PlayRequest {
                    request: engine.reserve_play(),
                    src: "biu-webdav://audio/list/id".into(),
                    start_secs: 1.2,
                    volume: 0.5,
                    muted: true,
                    rate: 1.0,
                    looping: false,
                }).unwrap();
                eprintln!("{scenario}: mpv ready after {:?} (120 ms server delay)", click.elapsed());
                assert!(state.is_playing && !state.is_loading);
                assert!((state.current_time - 1.2).abs() < 0.2);
                let (_, track, _) = dav.open_track("list", "id").unwrap();
                assert!(dav.cached_audio_path(&track_version(&track), track.size).is_some());
                assert_eq!(requests.load(Ordering::Relaxed), expected);
                engine.stop();
            }
        }).await.unwrap();
        server.abort();
    }

    #[test]
    #[ignore = "Requires a prepared libmpv runtime. Uses isolated state and null output."]
    fn mpv_engine_resumes_loops_and_stops() {
        use crate::audio_engine::{AudioEngineHandle, PlayRequest};
        use crate::bili_http::BiliHttpClient;
        use crate::storage::StorageManager;
        use crate::webdav::library::WebDavManager;

        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("silent.wav");
        std::fs::write(&path, wav()).unwrap();
        let db = Arc::new(StorageManager::new(root.path().into()).unwrap());
        let http = Arc::new(BiliHttpClient::new(root.path().into(), Default::default()).unwrap());
        let webdav = Arc::new(WebDavManager::new(db.clone(), http.clone()));
        let engine = AudioEngineHandle::new(http, webdav, db, PathBuf::new());
        let play = |offset| {
            engine
                .play(PlayRequest {
                    request: engine.reserve_play(),
                    src: path.to_string_lossy().into_owned(),
                    start_secs: offset,
                    volume: 0.3,
                    muted: true,
                    rate: 1.0,
                    looping: true,
                })
                .unwrap()
        };

        let initial = play(0.2);
        assert!(initial.is_playing);
        engine.pause();
        assert!(!engine.get_state().is_playing);
        engine.seek(2.3);
        let paused = engine.get_state();
        assert_eq!(paused.current_time, 2.3);
        assert!(paused.timeline > initial.timeline);
        let resumed = play(2.3);
        assert_eq!(resumed.timeline, paused.timeline);
        assert!(resumed.is_playing);
        let until = Instant::now() + Duration::from_secs(5);
        while engine.get_state().timeline == paused.timeline && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        let looped = engine.get_state();
        engine.stop();
        assert!(looped.timeline > paused.timeline);
        assert!(looped.current_time < 1.0);
        std::thread::sleep(Duration::from_millis(150));
        let stopped = engine.get_state();
        assert!(!stopped.is_playing);
        assert!(stopped.src.is_empty());
        assert_eq!(stopped.current_time, 0.0);
    }

    fn restart(player: &Player) {
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            match player.poll().unwrap() {
                Event::Restart => return,
                Event::End => panic!("premature EOF"),
                Event::Tick => {}
            }
        }
        panic!("mpv did not start");
    }

    #[test]
    #[ignore = "Requires a prepared libmpv runtime. Uses the null audio output."]
    fn mpv_transport() {
        let paused = Controls {
            volume: 0.42,
            muted: true,
            rate: 1.0,
            paused: true,
        };
        let bytes = wav();
        let length = bytes.len() as u64;
        let player = Player::start(
            None,
            Input::new(Cursor::new(bytes), Some(length)),
            0.5,
            paused,
        )
        .unwrap();
        restart(&player);
        assert!((player.duration().unwrap() - 3.0).abs() < 0.01);
        assert!((player.position().unwrap() - 0.5).abs() < 0.03);
        assert_eq!(player.number(c"volume"), Some(42.0));
        player.seek(2.0).unwrap();
        restart(&player);
        assert!((player.position().unwrap() - 2.0).abs() < 0.03);
        let playing = Controls {
            volume: 0.2,
            muted: false,
            rate: 1.5,
            paused: false,
        };
        player.controls(Some(paused), playing).unwrap();
        assert_eq!(player.number(c"speed"), Some(1.5));
        let until = Instant::now() + Duration::from_secs(4);
        let mut moved = false;
        while Instant::now() < until {
            if matches!(player.poll().unwrap(), Event::End) {
                assert!(moved);
                return;
            }
            moved |= player.position().is_some_and(|s| s > 2.1);
        }
        panic!("mpv did not finish");
    }

    #[test]
    #[ignore = "Requires a prepared libmpv runtime."]
    fn mpv_rejects_bad_input() {
        let player = Player::start(
            None,
            Input::new(Cursor::new([0; 24]), Some(24)),
            0.0,
            Controls {
                volume: 0.0,
                muted: true,
                rate: 1.0,
                paused: false,
            },
        )
        .unwrap();
        let until = Instant::now() + Duration::from_secs(4);
        while Instant::now() < until {
            match player.poll() {
                Err(_) => return,
                Ok(Event::Tick) => {}
                _ => panic!("invalid stream accepted"),
            }
        }
        panic!("invalid stream not rejected");
    }
}
