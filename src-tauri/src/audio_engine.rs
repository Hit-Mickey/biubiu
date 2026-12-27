mod media_clock;
mod spectrum;
#[cfg(all(test, desktop))]
mod webdav_tests;

use std::fs::File;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use reqwest::header::{ORIGIN, REFERER};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::bili_http::{BiliHttpClient, BILI_ORIGIN, BILI_REFERER};
use crate::http_audio::HttpAudio;
use crate::local_music::file_url_to_path_candidates;
use crate::mpv;
use crate::storage::StorageManager;
use crate::webdav::library::{track_version, WebDavManager};
use crate::webdav::playback::{Feed, Lease};
use media_clock::MediaClock;

const PLAY_MODE_SEQUENCE: u8 = 1;
const PLAY_MODE_LOOP: u8 = 2;
const PLAY_MODE_RANDOM: u8 = 3;
const PLAY_MODE_SINGLE: u8 = 4;

pub struct PlayRequest {
    pub request: u64,
    pub src: String,
    pub start_secs: f64,
    pub volume: f32,
    pub muted: bool,
    pub rate: f32,
    pub looping: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAudioStateSnapshot {
    pub timeline: u64,
    pub src: String,
    pub is_playing: bool,
    pub is_loading: bool,
    pub current_time: f64,
    pub duration: f64,
    pub volume: f32,
    pub muted: bool,
    pub rate: f32,
    pub looping: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub play_id: Option<String>,
    pub next_id: Option<String>,
    #[serde(default)]
    pub queue_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub random_offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub play_mode: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_single: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeTrackMetadata {
    pub play_id: Option<String>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub cover: Option<String>,
    pub duration: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeQueueTrack {
    pub id: String,
    pub title: String,
    #[serde(rename = "type")]
    pub track_type: String,
    pub source: Option<String>,
    pub bvid: Option<String>,
    pub aid: Option<String>,
    pub cid: Option<String>,
    pub sid: Option<i64>,
    pub audio_url: Option<String>,
    pub cover: Option<String>,
    pub owner_name: Option<String>,
    pub page_title: Option<String>,
    pub page_cover: Option<String>,
    pub page_index: Option<i32>,
    pub total_page: Option<i32>,
    pub duration: Option<f64>,
    pub web_dav_list_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeQueueSnapshot {
    // Missing means a cursor/mode update, while [] explicitly replaces the queue.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list: Option<Vec<NativeQueueTrack>>,
    pub play_id: Option<String>,
    pub next_id: Option<String>,
    pub random_offset: Option<usize>,
    pub play_mode: u8,
    pub should_keep_pages_order_in_random_play_mode: bool,
}

impl NativeQueueSnapshot {
    fn tracks(&self) -> &[NativeQueueTrack] {
        self.list.as_deref().unwrap_or_default()
    }

    fn clears_resume(&self) -> bool {
        // Backup restore coalesces clear + replace into a nonempty, unselected queue.
        self.list
            .as_ref()
            .is_some_and(|list| list.is_empty() || self.play_id.is_none())
    }

    fn apply(&mut self, mut update: Self) -> bool {
        if update.list.is_none() {
            if self.list.is_none() {
                return false;
            }
            update.list = self.list.take();
        }
        *self = update;
        true
    }

    fn next_index(&mut self, cur_idx: usize) -> usize {
        let length = self.tracks().len();
        if self.play_mode == PLAY_MODE_RANDOM && length > 1 {
            let cur = &self.tracks()[cur_idx];
            let mut chosen = None;
            if self.should_keep_pages_order_in_random_play_mode {
                if let (Some(bvid), Some(p), Some(total)) =
                    (cur.bvid.as_deref(), cur.page_index, cur.total_page)
                {
                    if p < total {
                        chosen = self.tracks().iter().position(|t| {
                            t.bvid.as_deref() == Some(bvid) && t.page_index == Some(p + 1)
                        });
                    }
                }
            }
            chosen.unwrap_or_else(|| {
                let seed = chrono::Utc::now().timestamp_subsec_nanos() as usize;
                let offset = *self
                    .random_offset
                    .get_or_insert_with(|| 1 + (seed % (length - 1)));
                let offset = offset.clamp(1, length - 1);
                (cur_idx + offset) % length
            })
        } else {
            (cur_idx + 1) % length
        }
    }

    fn upcoming(&mut self) -> Option<&NativeQueueTrack> {
        if self.play_mode == PLAY_MODE_SINGLE || self.tracks().len() < 2 {
            return None;
        }
        let current = self.play_id.as_ref()?;
        let index = self.tracks().iter().position(|item| &item.id == current)?;
        if self.play_mode == PLAY_MODE_SEQUENCE && index + 1 == self.tracks().len() {
            return None;
        }
        if let Some(id) = self.next_id.as_ref() {
            return self.tracks().iter().find(|item| &item.id == id);
        }
        let next = self.next_index(index);
        self.tracks().get(next)
    }
}

impl Default for NativeQueueSnapshot {
    fn default() -> Self {
        Self {
            list: None,
            play_id: None,
            next_id: None,
            random_offset: None,
            play_mode: PLAY_MODE_LOOP,
            should_keep_pages_order_in_random_play_mode: true,
        }
    }
}

#[cfg(desktop)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniCommandPayload {
    pub current_time: Option<f64>,
    pub volume: Option<f32>,
    pub volume_delta: Option<f32>,
}

struct SharedAudioCore {
    // Serialize track changes with position samples from the mpv worker.
    active: Mutex<bool>,
    is_playing: AtomicBool,
    volume_bits: AtomicU32,
    muted: AtomicBool,
    rate_bits: AtomicU32,
    looping: AtomicBool,
    generation: AtomicU64,
    // Unlike the decoder generation, the timeline also changes on in-place seeks.
    timeline: AtomicU64,
    /// Current playback position in milliseconds
    position_ms: AtomicU64,
    /// Total duration in milliseconds (0 if unknown)
    duration_ms: AtomicU64,
    /// Pending seek target in milliseconds (u64::MAX means none)
    seek_target_ms: AtomicU64,
    fft_enabled: AtomicBool,
}

impl SharedAudioCore {
    fn new() -> Self {
        Self {
            active: Mutex::new(false),
            is_playing: AtomicBool::new(false),
            volume_bits: AtomicU32::new(0.5_f32.to_bits()),
            muted: AtomicBool::new(false),
            rate_bits: AtomicU32::new(1.0_f32.to_bits()),
            looping: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            timeline: AtomicU64::new(0),
            position_ms: AtomicU64::new(0),
            duration_ms: AtomicU64::new(0),
            seek_target_ms: AtomicU64::new(u64::MAX),
            fft_enabled: AtomicBool::new(false),
        }
    }

    fn volume(&self) -> f32 {
        f32::from_bits(self.volume_bits.load(Ordering::Relaxed))
    }

    fn rate(&self) -> f32 {
        f32::from_bits(self.rate_bits.load(Ordering::Relaxed)).clamp(0.5, 2.0)
    }

    fn controls(&self) -> mpv::Controls {
        mpv::Controls {
            volume: self.volume(),
            muted: self.muted.load(Ordering::Relaxed),
            rate: self.rate(),
            paused: !self.is_playing.load(Ordering::SeqCst),
        }
    }

    fn current_secs(&self) -> f64 {
        self.position_ms.load(Ordering::Relaxed) as f64 / 1000.0
    }

    fn duration_secs(&self) -> f64 {
        self.duration_ms.load(Ordering::Relaxed) as f64 / 1000.0
    }
}

pub struct AudioEngineHandle {
    core: SharedAudioCore,
    pub lyrics: crate::lyrics::PlaybackLyrics,
    pub sleep_deadline: AtomicU64,
    pub reporter: crate::play_report::PlayReporter,
    #[cfg(target_os = "android")]
    pub mix_with_other_apps: AtomicBool,
    http: Arc<BiliHttpClient>,
    webdav: Arc<WebDavManager>,
    storage: Arc<StorageManager>,
    ffmpeg_path: RwLock<PathBuf>,
    current_src: RwLock<String>,
    metadata: RwLock<NativeTrackMetadata>,
    queue: RwLock<NativeQueueSnapshot>,
    next_prepared: AtomicBool,
    app_handle: RwLock<Option<AppHandle>>,
    play_request: Mutex<u64>,
    media_clock: Mutex<Option<MediaClock>>,
    #[cfg(desktop)]
    smtc_tx: Mutex<Option<std::sync::mpsc::Sender<SmtcUpdate>>>,
}

#[cfg(desktop)]
enum SmtcUpdate {
    Metadata {
        title: String,
        artist: Option<String>,
        cover: Option<String>,
        duration_secs: Option<f64>,
    },
    Playback {
        is_playing: bool,
        position_secs: f64,
    },
    Stopped,
}

impl AudioEngineHandle {
    #[cfg(target_os = "android")]
    pub(crate) fn position_ms(&self) -> u64 {
        self.core.position_ms.load(Ordering::Relaxed)
    }

    pub fn new(
        http: Arc<BiliHttpClient>,
        webdav: Arc<WebDavManager>,
        storage: Arc<StorageManager>,
        ffmpeg_path: PathBuf,
    ) -> Arc<Self> {
        let engine = Arc::new(Self {
            core: SharedAudioCore::new(),
            lyrics: Default::default(),
            sleep_deadline: AtomicU64::new(0),
            reporter: crate::play_report::PlayReporter::new(http.clone(), &storage),
            #[cfg(target_os = "android")]
            mix_with_other_apps: AtomicBool::new(
                storage
                    .read_json("app-settings")
                    .ok()
                    .flatten()
                    .and_then(|s| s.pointer("/appSettings/mixWithOtherApps")?.as_bool())
                    .unwrap_or(true),
            ),
            http,
            webdav,
            storage,
            ffmpeg_path: RwLock::new(ffmpeg_path),
            current_src: RwLock::new(String::new()),
            metadata: RwLock::new(NativeTrackMetadata::default()),
            queue: RwLock::new(NativeQueueSnapshot::default()),
            next_prepared: AtomicBool::new(false),
            app_handle: RwLock::new(None),
            play_request: Mutex::new(0),
            media_clock: Mutex::new(None),
            #[cfg(desktop)]
            smtc_tx: Mutex::new(None),
        });
        engine.spawn_progress_worker();
        engine
    }

    pub fn set_app_handle(self: &Arc<Self>, app: AppHandle) {
        *self.app_handle.write() = Some(app);
        #[cfg(desktop)]
        self.start_os_media_controls();
    }

    pub fn set_ffmpeg_path(&self, path: PathBuf) {
        *self.ffmpeg_path.write() = path;
    }

    fn spawn_progress_worker(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        std::thread::Builder::new()
            .name("biubiu-audio-ticks".to_string())
            .spawn(move || {
                let mut last_save = Instant::now();
                let mut last_report = Instant::now();

                loop {
                    std::thread::sleep(Duration::from_millis(200));
                    let Some(engine) = weak.upgrade() else {
                        break;
                    };
                    let playing = engine.core.is_playing.load(Ordering::Relaxed)
                        && *engine.core.active.lock();
                    if playing && last_report.elapsed() >= Duration::from_secs(1) {
                        last_report = Instant::now();
                        engine.prepare_next();
                        if let Some(track) = engine.current_track() {
                            engine.reporter.playing(
                                &track,
                                engine.core.current_secs(),
                                engine.core.duration_secs(),
                            );
                        }
                    }
                    let deadline = engine.sleep_deadline.load(Ordering::SeqCst);
                    if deadline > 0
                        && chrono::Utc::now().timestamp_millis() as u64 >= deadline
                        && engine
                            .sleep_deadline
                            .compare_exchange(deadline, 0, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                    {
                        engine.pause();
                        if let Some(app) = engine.app_handle.read().as_ref() {
                            let _ = app.emit("sleep://expired", ());
                        }
                    }
                    if playing && last_save.elapsed() >= Duration::from_secs(5) {
                        engine.save_progress();
                        last_save = Instant::now();
                    }
                    if playing {
                        engine.emit_progress();
                    }
                }
            })
            .ok();
    }

    #[cfg(desktop)]
    fn start_os_media_controls(self: &Arc<Self>) {
        let engine = self.clone();
        let (tx, rx) = std::sync::mpsc::channel::<SmtcUpdate>();
        *self.smtc_tx.lock() = Some(tx);

        std::thread::Builder::new()
            .name("biubiu-smtc".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                let hwnd_ptr = create_hidden_message_hwnd();
                #[cfg(not(target_os = "windows"))]
                let hwnd_ptr: Option<*mut std::ffi::c_void> = None;

                let config = souvlaki::PlatformConfig {
                    dbus_name: "biubiu",
                    display_name: "BiuBiu",
                    hwnd: hwnd_ptr,
                };
                let Ok(mut controls) = souvlaki::MediaControls::new(config) else {
                    return;
                };
                let eng_evt = engine.clone();
                let _ = controls.attach(move |event: souvlaki::MediaControlEvent| match event {
                    souvlaki::MediaControlEvent::Play
                        if !eng_evt.core.is_playing.load(Ordering::Relaxed) =>
                    {
                        eng_evt.dispatch_control("toggle")
                    }
                    souvlaki::MediaControlEvent::Pause => eng_evt.pause(),
                    souvlaki::MediaControlEvent::Toggle => eng_evt.dispatch_control("toggle"),
                    souvlaki::MediaControlEvent::Next => eng_evt.dispatch_control("next"),
                    souvlaki::MediaControlEvent::Previous => eng_evt.dispatch_control("prev"),
                    souvlaki::MediaControlEvent::SetPosition(pos) => {
                        eng_evt.seek(pos.0.as_secs_f64());
                    }
                    _ => {}
                });

                while let Ok(msg) = rx.recv() {
                    match msg {
                        SmtcUpdate::Metadata {
                            title,
                            artist,
                            cover,
                            duration_secs,
                        } => {
                            let _ = controls.set_metadata(souvlaki::MediaMetadata {
                                title: Some(&title),
                                artist: artist.as_deref(),
                                album: None,
                                cover_url: cover.as_deref(),
                                duration: duration_secs
                                    .filter(|d| d.is_finite() && *d > 0.0)
                                    .map(Duration::from_secs_f64),
                            });
                        }
                        SmtcUpdate::Playback {
                            is_playing,
                            position_secs,
                        } => {
                            let progress = Some(souvlaki::MediaPosition(Duration::from_secs_f64(
                                position_secs.max(0.0),
                            )));
                            let pb = if is_playing {
                                souvlaki::MediaPlayback::Playing { progress }
                            } else {
                                souvlaki::MediaPlayback::Paused { progress }
                            };
                            let _ = controls.set_playback(pb);
                        }
                        SmtcUpdate::Stopped => {
                            let _ = controls.set_playback(souvlaki::MediaPlayback::Stopped);
                        }
                    }
                }
            })
            .ok();
    }

    pub fn get_state(&self) -> NativeAudioStateSnapshot {
        let playing = self.core.is_playing.load(Ordering::Relaxed);
        let loading = playing
            && !*self.core.active.lock()
            && self.current_src.read().starts_with("biu-webdav://audio/");
        let meta = self.metadata.read().clone();
        let q = self.queue.read();
        let cur_item = q
            .play_id
            .as_deref()
            .and_then(|id| q.tracks().iter().find(|t| t.id == id));
        let title = meta
            .title
            .or_else(|| cur_item.map(|i| i.page_title.clone().unwrap_or_else(|| i.title.clone())));
        let artist = meta
            .artist
            .or_else(|| cur_item.and_then(|i| i.owner_name.clone()));
        let cover = meta
            .cover
            .or_else(|| cur_item.and_then(|i| i.page_cover.clone().or_else(|| i.cover.clone())));
        let dur = {
            let engine_dur = self.core.duration_secs();
            if engine_dur > 0.0 {
                engine_dur
            } else {
                meta.duration
                    .or_else(|| cur_item.and_then(|i| i.duration))
                    .unwrap_or(0.0)
            }
        };

        NativeAudioStateSnapshot {
            timeline: self.core.timeline.load(Ordering::SeqCst),
            src: self.current_src.read().clone(),
            is_playing: playing && !loading,
            is_loading: loading,
            current_time: self.core.current_secs(),
            duration: dur,
            volume: self.core.volume(),
            muted: self.core.muted.load(Ordering::Relaxed),
            rate: self.core.rate(),
            looping: self.core.looping.load(Ordering::Relaxed),
            play_id: q.play_id.clone().or(meta.play_id),
            next_id: q.next_id.clone(),
            queue_ready: q.list.is_some(),
            random_offset: q.random_offset,
            title,
            artist,
            cover,
            play_mode: Some(q.play_mode),
            is_single: Some(q.tracks().len() == 1),
        }
    }

    fn emit_progress(&self) {
        let mut guard = self.media_clock.lock();
        let Some(clock) = guard.as_mut() else { return };
        let (timeline, position, duration) = {
            let active = self.core.active.lock();
            let timeline = self.core.timeline.load(Ordering::SeqCst);
            if !*active
                || !self.core.is_playing.load(Ordering::SeqCst)
                || clock.timeline != timeline
            {
                return;
            }
            (
                timeline,
                self.core.position_ms.load(Ordering::Relaxed),
                self.core.duration_secs(),
            )
        };
        // Souvlaki exposes position but no rate, so desktop clocks assume 1x.
        let speed = if cfg!(desktop) { 1.0 } else { self.core.rate() };
        let corrected = clock.sample(Instant::now(), position, speed, false);
        let buffering = clock.buffering;
        if corrected {
            let snap = self.get_state();
            if snap.timeline != timeline || !snap.is_playing {
                return;
            }
            self.sync_system_media(&snap, buffering);
        }
        drop(guard);
        // Android's WebView can be suspended for minutes. Do not queue stale
        // positions for it to replay when the activity returns.
        #[cfg(target_os = "android")]
        if !crate::android::foreground() {
            return;
        }
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit(
                "audio://progress",
                serde_json::json!({
                    "timeline": timeline, "currentTime": position as f64 / 1000.0,
                    "duration": duration, "buffering": buffering,
                }),
            );
        }
    }

    pub fn emit_state(&self) {
        let mut guard = self.media_clock.lock();
        let snap = self.get_state();
        if snap.is_playing {
            let now = Instant::now();
            let pos = millis(snap.current_time);
            match guard.as_mut() {
                Some(clock) if clock.timeline == snap.timeline => {
                    clock.sample(now, pos, snap.rate, true);
                }
                _ => *guard = Some(MediaClock::new(snap.timeline, now, pos)),
            }
        } else {
            *guard = None;
        }
        self.sync_system_media(&snap, guard.as_ref().is_some_and(|c| c.buffering));
        drop(guard);
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit("audio://state", &snap);
            #[cfg(target_os = "windows")]
            crate::thumbar::update_thumbar_state(app, snap.is_playing);
        }
    }

    fn sync_system_media(&self, snap: &NativeAudioStateSnapshot, buffering: bool) {
        #[cfg(target_os = "android")]
        if self.app_handle.read().is_some() {
            crate::android::sync_media(
                snap,
                self.mix_with_other_apps.load(Ordering::Relaxed),
                buffering,
            );
        }
        #[cfg(desktop)]
        if let Some(tx) = self.smtc_tx.lock().as_ref() {
            let _ = tx.send(SmtcUpdate::Playback {
                is_playing: snap.is_playing && !buffering,
                position_secs: snap.current_time,
            });
        }
    }

    pub fn set_metadata(&self, meta: NativeTrackMetadata) {
        #[cfg(desktop)]
        if let Some(tx) = self.smtc_tx.lock().as_ref() {
            let _ = tx.send(SmtcUpdate::Metadata {
                title: meta.title.clone().unwrap_or_else(|| "BiuBiu".into()),
                artist: meta.artist.clone(),
                cover: meta.cover.clone(),
                duration_secs: meta.duration,
            });
        }
        *self.metadata.write() = meta;
        self.emit_state();
    }

    pub fn sync_queue(&self, snapshot: NativeQueueSnapshot) {
        let clear = snapshot.clears_resume();
        {
            let mut queue = self.queue.write();
            let changed = queue.play_id != snapshot.play_id;
            if !queue.apply(snapshot) {
                return;
            }
            if changed {
                self.lyrics.retain_track(queue.play_id.as_deref());
            }
            self.set_loop(queue.play_mode == PLAY_MODE_SINGLE);
        }
        if clear {
            *self.metadata.write() = NativeTrackMetadata::default();
            let _ = self.storage.clear_json("playback-resume");
        }
        self.next_prepared.store(false, Ordering::Release);
        // Queue hydration restores the song and position without opening mpv.
        if self.current_src.read().is_empty() {
            self.prepare_track(self.current_track());
        }
        self.emit_state();
    }

    fn prepare_track(&self, track: Option<NativeQueueTrack>) {
        if let Some(track) = track.filter(|t| t.source.as_deref() == Some("webdav")) {
            if let Some(list) = track.web_dav_list_id {
                self.webdav.prefetch(&list, &track.id);
                return;
            }
        }
        self.webdav.playback.discard();
    }

    fn prepare_next(&self) {
        let remaining = self.core.duration_secs() - self.core.current_secs();
        if remaining <= 0.0 || remaining > 12.0 || self.next_prepared.swap(true, Ordering::AcqRel) {
            return;
        }
        let track = self.queue.write().upcoming().cloned();
        self.prepare_track(track);
    }

    pub fn set_fft_enabled(&self, enabled: bool) {
        self.core.fft_enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn set_volume(&self, volume: f32) {
        let clamped = volume.clamp(0.0, 1.0);
        self.core
            .volume_bits
            .store(clamped.to_bits(), Ordering::Relaxed);
        self.emit_state();
    }

    pub fn set_muted(&self, muted: bool) {
        self.core.muted.store(muted, Ordering::Relaxed);
        self.emit_state();
    }

    pub fn set_rate(&self, rate: f32) {
        let clamped = rate.clamp(0.5, 2.0);
        self.core
            .rate_bits
            .store(clamped.to_bits(), Ordering::Relaxed);
        self.emit_state();
    }

    pub fn set_loop(&self, looping: bool) {
        self.core.looping.store(looping, Ordering::Relaxed);
    }

    pub fn current_track(&self) -> Option<NativeQueueTrack> {
        let queue = self.queue.read();
        queue
            .tracks()
            .iter()
            .find(|t| Some(&t.id) == queue.play_id.as_ref())
            .cloned()
    }

    pub fn save_progress(&self) {
        let snap = self.get_state();
        if snap.src.is_empty() {
            return;
        }
        let mut data = serde_json::json!({ "playId": snap.play_id, "nextId": snap.next_id, "position": snap.current_time,
            "volume": snap.volume, "isMuted": snap.muted, "playMode": snap.play_mode, "rate": snap.rate });
        // Queue IPC can lag a track switch. The logical source identifies the
        // actual decoder even if the WebView queue is gone on the next launch.
        if let Some((list, track)) = snap
            .src
            .strip_prefix("biu-webdav://audio/")
            .and_then(|s| s.split_once('/'))
        {
            data["playId"] = track.into();
            data["webDavListId"] = list.into();
            data["title"] = snap.title.into();
            data["duration"] = snap.duration.into();
        }
        let _ = self.storage.write_json("playback-resume", &data);
    }

    pub fn reserve_play(&self) -> u64 {
        let mut request = self.play_request.lock();
        *request += 1;
        *request
    }

    pub fn pause(&self) {
        self.reserve_play();
        self.core.is_playing.store(false, Ordering::SeqCst);
        self.reporter
            .finish(false, self.core.current_secs(), self.core.duration_secs());
        self.save_progress();
        self.emit_state();
    }

    pub fn stop(&self) {
        self.reserve_play();
        self.finish_play_report();
        self.core.is_playing.store(false, Ordering::SeqCst);
        {
            let mut active = self.core.active.lock();
            self.core.generation.fetch_add(1, Ordering::SeqCst);
            self.core.timeline.fetch_add(1, Ordering::SeqCst);
            self.core.position_ms.store(0, Ordering::SeqCst);
            self.core.duration_ms.store(0, Ordering::SeqCst);
            self.core.seek_target_ms.store(u64::MAX, Ordering::SeqCst);
            *self.current_src.write() = String::new();
            self.webdav.playback.claim("");
            *active = false;
        }
        #[cfg(desktop)]
        if let Some(tx) = self.smtc_tx.lock().as_ref() {
            let _ = tx.send(SmtcUpdate::Stopped);
        }
        self.emit_state();
    }

    pub fn seek(&self, position_secs: f64) {
        self.seek_source(position_secs, None);
    }

    pub fn seek_source(&self, position_secs: f64, src: Option<&str>) {
        {
            let _active = self.core.active.lock();
            if src.is_some_and(|s| s != *self.current_src.read()) {
                return;
            }
            let clamped_ms = millis(position_secs);
            self.core.timeline.fetch_add(1, Ordering::SeqCst);
            self.core.position_ms.store(clamped_ms, Ordering::SeqCst);
            self.core.seek_target_ms.store(clamped_ms, Ordering::SeqCst);
        }
        self.save_progress();
        self.emit_state();
    }

    pub fn play(self: &Arc<Self>, req: PlayRequest) -> Result<NativeAudioStateSnapshot, String> {
        let PlayRequest {
            request,
            src,
            start_secs,
            volume,
            muted,
            rate,
            looping,
        } = req;
        let active = self.play_request.lock();
        if *active != request {
            return Err("play interrupted".into());
        }
        self.core
            .volume_bits
            .store(volume.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
        self.core.muted.store(muted, Ordering::Relaxed);
        self.core
            .rate_bits
            .store(rate.clamp(0.5, 2.0).to_bits(), Ordering::Relaxed);
        self.core.looping.store(looping, Ordering::Relaxed);

        let same_src = *self.current_src.read() == src && !src.is_empty();
        if same_src
            && *self.core.active.lock()
            && (start_secs - self.core.current_secs()).abs() < 1.2
        {
            self.core.is_playing.store(true, Ordering::SeqCst);
            drop(active);
            self.emit_state();
            return Ok(self.get_state());
        }

        self.finish_play_report();
        let (gen, lease) = {
            let mut loaded = self.core.active.lock();
            *loaded = false;
            let gen = self.core.generation.fetch_add(1, Ordering::SeqCst) + 1;
            self.core.timeline.fetch_add(1, Ordering::SeqCst);
            *self.current_src.write() = src.clone();
            self.core
                .position_ms
                .store(millis(start_secs), Ordering::SeqCst);
            self.core.duration_ms.store(0, Ordering::SeqCst);
            self.core.seek_target_ms.store(u64::MAX, Ordering::SeqCst);
            self.core.is_playing.store(true, Ordering::SeqCst);
            self.next_prepared.store(false, Ordering::Release);
            (gen, self.webdav.playback.claim(&src))
        };
        drop(active);
        if src.starts_with("biu-webdav://audio/") {
            self.emit_state();
        }
        let engine = self.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let timeout = if src.starts_with("biu-webdav://") {
            35
        } else {
            12
        };
        let result = std::thread::Builder::new()
            .name(format!("biubiu-mpv-{gen}"))
            .spawn(move || {
                let mut ready = Some(tx);
                if let Err(err) = run_player(&engine, gen, &src, start_secs, &mut ready, lease) {
                    if let Some(tx) = ready {
                        let _ = tx.send(Err(err));
                    } else {
                        playback_failed(&engine, gen, err);
                    }
                }
            })
            .map_err(|e| format!("无法启动 mpv 线程: {e}"))
            .and_then(|_| {
                rx.recv_timeout(Duration::from_secs(timeout)).map_err(|e| {
                    match e {
                        std::sync::mpsc::RecvTimeoutError::Timeout => "音频加载超时",
                        std::sync::mpsc::RecvTimeoutError::Disconnected => "play interrupted",
                    }
                    .to_owned()
                })?
            });

        {
            let mut loaded = self.core.active.lock();
            if self.core.generation.load(Ordering::SeqCst) != gen {
                return Err("play interrupted".into());
            }
            if result.is_err() {
                self.webdav.playback.claim("");
                self.core.generation.fetch_add(1, Ordering::SeqCst);
                self.core.is_playing.store(false, Ordering::SeqCst);
                *loaded = false;
            }
        }
        if *self.play_request.lock() != request {
            return Err("play interrupted".into());
        }
        if result.is_ok() && self.current_src.read().starts_with("biu-webdav://audio/") {
            self.save_progress();
        }
        self.emit_state();
        result.map(|_| self.get_state())
    }

    /// Dispatch media control (from tray, shortcut, thumbar, SMTC, or mini player).
    /// Uses Main WebView if alive (preserving Bilibili heartbeats/history/lyrics),
    /// or autonomously controls the Rust audio engine & queue when Main WebView is destroyed!
    pub fn dispatch_control(self: &Arc<Self>, command: &str) {
        let has_main = self
            .app_handle
            .read()
            .as_ref()
            .and_then(|app| app.get_webview_window("main"))
            .is_some();

        #[cfg(target_os = "android")]
        let has_main = has_main && crate::android::foreground();
        if has_main {
            if let Some(app) = self.app_handle.read().as_ref() {
                match command {
                    "toggle" | "togglePlay" => {
                        let _ = app.emit("player://command", "toggle");
                    }
                    "prev" => {
                        let _ = app.emit("player://command", "prev");
                    }
                    "next" => {
                        let _ = app.emit("player://command", "next");
                    }
                    other => {
                        let _ = app.emit("shortcut://command", other);
                    }
                }
                return;
            }
        }

        // Autonomous Rust playback control when main WebView is destroyed
        match command {
            "toggle" | "togglePlay" => {
                if self.core.is_playing.load(Ordering::Relaxed) {
                    self.pause();
                } else {
                    let src = self.current_src.read().clone();
                    if !src.is_empty() {
                        let eng = self.clone();
                        let pos = self.core.current_secs();
                        let vol = self.core.volume();
                        let muted = self.core.muted.load(Ordering::Relaxed);
                        let rate = self.core.rate();
                        let looping = self.core.looping.load(Ordering::Relaxed);
                        let request = self.reserve_play();
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ = eng.play(PlayRequest {
                                request,
                                src,
                                start_secs: pos,
                                volume: vol,
                                muted,
                                rate,
                                looping,
                            });
                        });
                    } else {
                        self.autonomous_play_current();
                    }
                }
            }
            "next" => self.autonomous_next(),
            "prev" => self.autonomous_prev(),
            "volumeUp" => self.set_volume((self.core.volume() + 0.05).min(1.0)),
            "volumeDown" => self.set_volume((self.core.volume() - 0.05).max(0.0)),
            _ => {}
        }
    }

    #[cfg(desktop)]
    pub fn handle_mini_command(
        self: &Arc<Self>,
        command: &str,
        payload: Option<MiniCommandPayload>,
    ) {
        match command {
            "init" => self.emit_state(),
            "togglePlay" => self.dispatch_control("toggle"),
            "next" => self.dispatch_control("next"),
            "prev" => self.dispatch_control("prev"),
            "seek" => {
                if let Some(t) = payload.and_then(|p| p.current_time) {
                    self.seek(t);
                }
            }
            "setVolume" => {
                if let Some(v) = payload.and_then(|p| p.volume) {
                    let clamped = v.clamp(0.0, 1.0);
                    if clamped > 0.0 && self.core.muted.load(Ordering::Relaxed) {
                        self.core.muted.store(false, Ordering::Relaxed);
                    }
                    self.set_volume(clamped);
                    self.emit_track_changed();
                }
            }
            "adjustVolume" => {
                if let Some(delta) = payload.and_then(|p| p.volume_delta) {
                    let base = if self.core.muted.load(Ordering::Relaxed) {
                        0.0
                    } else {
                        self.core.volume()
                    };
                    let next = (base + delta).clamp(0.0, 1.0);
                    if next > 0.0 {
                        self.core.muted.store(false, Ordering::Relaxed);
                    }
                    self.set_volume(next);
                    self.emit_track_changed();
                }
            }
            "toggleMute" => {
                let next = !self.core.muted.load(Ordering::Relaxed);
                self.set_muted(next);
                self.emit_track_changed();
            }
            "volumeUp" => {
                self.set_volume((self.core.volume() + 0.05).min(1.0));
                self.emit_track_changed();
            }
            "volumeDown" => {
                self.set_volume((self.core.volume() - 0.05).max(0.0));
                self.emit_track_changed();
            }
            "togglePlayMode" => {
                let next_mode = {
                    let mut q = self.queue.write();
                    q.play_mode = match q.play_mode {
                        PLAY_MODE_SEQUENCE => PLAY_MODE_LOOP,
                        PLAY_MODE_LOOP => PLAY_MODE_RANDOM,
                        PLAY_MODE_RANDOM => PLAY_MODE_SINGLE,
                        _ => PLAY_MODE_SEQUENCE,
                    };
                    q.play_mode
                };
                self.next_prepared.store(false, Ordering::Release);
                self.set_loop(next_mode == PLAY_MODE_SINGLE);
                self.emit_state();
                self.emit_track_changed();
            }
            _ => {}
        }
    }

    fn emit_track_changed(&self) {
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit("audio://track-changed", self.get_state());
        }
    }

    fn finish_play_report(&self) {
        self.reporter
            .finish(true, self.core.current_secs(), self.core.duration_secs());
    }

    fn on_track_ended(self: &Arc<Self>, gen: u64) {
        let timeline = {
            let mut active = self.core.active.lock();
            if self.core.generation.load(Ordering::SeqCst) != gen {
                return;
            }
            *active = false;
            self.core.is_playing.store(false, Ordering::SeqCst);
            self.core.timeline.load(Ordering::SeqCst)
        };
        self.emit_state();
        self.finish_play_report();
        let has_main = self
            .app_handle
            .read()
            .as_ref()
            .and_then(|app| app.get_webview_window("main"))
            .is_some();

        #[cfg(target_os = "android")]
        let has_main = has_main && crate::android::foreground();
        if has_main {
            if let Some(app) = self.app_handle.read().as_ref() {
                let _ = app.emit(
                    "audio://ended",
                    serde_json::json!({ "looped": false, "timeline":timeline }),
                );
            }
            return;
        }

        // Main WebView is destroyed: advance queue natively in Rust!
        let should_stop = {
            let q = self.queue.read();
            if q.tracks().is_empty() {
                true
            } else if q.play_mode == PLAY_MODE_SEQUENCE {
                let idx = q
                    .play_id
                    .as_deref()
                    .and_then(|id| q.tracks().iter().position(|t| t.id == id))
                    .unwrap_or(0);
                idx + 1 >= q.tracks().len()
            } else {
                false
            }
        };

        if should_stop {
            self.core.position_ms.store(0, Ordering::SeqCst);
            self.pause();
            return;
        }
        self.autonomous_next();
    }

    fn autonomous_next(self: &Arc<Self>) {
        let target_track = {
            let mut q = self.queue.write();
            if q.tracks().is_empty() {
                return;
            }
            if let Some(next_id) = q.next_id.take() {
                q.play_id = Some(next_id);
            } else {
                let cur_idx = q
                    .play_id
                    .as_deref()
                    .and_then(|id| q.tracks().iter().position(|t| t.id == id))
                    .unwrap_or(0);
                let next_idx = q.next_index(cur_idx);
                q.play_id = Some(q.tracks()[next_idx].id.clone());
            }
            q.random_offset = None;
            q.play_id
                .as_deref()
                .and_then(|id| q.tracks().iter().find(|t| t.id == id))
                .cloned()
        };
        if let Some(track) = target_track {
            self.spawn_autonomous_track_play(track);
        }
    }

    fn autonomous_prev(self: &Arc<Self>) {
        let target_track = {
            let mut q = self.queue.write();
            if q.tracks().is_empty() {
                return;
            }
            let cur_idx = q
                .play_id
                .as_deref()
                .and_then(|id| q.tracks().iter().position(|t| t.id == id))
                .unwrap_or(0);
            let prev_idx = (cur_idx + q.tracks().len() - 1) % q.tracks().len();
            q.random_offset = None;
            q.play_id = Some(q.tracks()[prev_idx].id.clone());
            Some(q.tracks()[prev_idx].clone())
        };
        if let Some(track) = target_track {
            self.spawn_autonomous_track_play(track);
        }
    }

    fn autonomous_play_current(self: &Arc<Self>) {
        let track = {
            let q = self.queue.read();
            q.play_id
                .as_deref()
                .and_then(|id| q.tracks().iter().find(|t| t.id == id))
                .cloned()
        };
        if let Some(t) = track {
            self.spawn_autonomous_track_play(t);
        }
    }

    fn spawn_autonomous_track_play(self: &Arc<Self>, track: NativeQueueTrack) {
        self.lyrics
            .retain_track(self.queue.read().play_id.as_deref());
        self.stop();
        let request = self.reserve_play();
        let eng = self.clone();
        tauri::async_runtime::spawn(async move {
            let url = match eng.resolve_track_audio_url(&track).await {
                Some(u) => u,
                None => return,
            };
            if *eng.play_request.lock() != request
                || eng.queue.read().play_id.as_deref() != Some(&track.id)
            {
                return;
            }
            let title = track
                .page_title
                .clone()
                .unwrap_or_else(|| track.title.clone());
            let cover = track.page_cover.clone().or_else(|| track.cover.clone());
            eng.set_metadata(NativeTrackMetadata {
                play_id: Some(track.id.clone()),
                title: Some(title),
                artist: track.owner_name.clone(),
                cover,
                duration: track.duration,
            });
            let vol = eng.core.volume();
            let muted = eng.core.muted.load(Ordering::Relaxed);
            let rate = eng.core.rate();
            let looping = eng.core.looping.load(Ordering::Relaxed);
            tauri::async_runtime::spawn_blocking(move || {
                if *eng.play_request.lock() != request
                    || eng.queue.read().play_id.as_deref() != Some(&track.id)
                {
                    return;
                }
                if eng
                    .play(PlayRequest {
                        request,
                        src: url,
                        start_secs: 0.0,
                        volume: vol,
                        muted,
                        rate,
                        looping,
                    })
                    .is_ok()
                {
                    eng.emit_track_changed();
                }
            });
        });
    }

    async fn resolve_track_audio_url(&self, track: &NativeQueueTrack) -> Option<String> {
        let src_kind = track.source.as_deref().unwrap_or("online");
        if src_kind == "webdav" {
            if let Some(id) = track.web_dav_list_id.as_deref().filter(|id| !id.is_empty()) {
                return Some(format!("biu-webdav://audio/{id}/{}", track.id));
            }
            return track
                .audio_url
                .clone()
                .filter(|url| url.starts_with("biu-webdav://audio/"));
        }
        if src_kind == "local" {
            return track.audio_url.clone();
        }
        if let Some(ref existing) = track.audio_url {
            if is_bili_url_still_valid(existing) {
                return Some(existing.clone());
            }
        }
        let preferred_host = self
            .storage
            .get_app_setting_string("preferredAudioHost")
            .unwrap_or_default();
        if track.track_type == "mv" {
            let bvid = track.bvid.as_deref()?;
            let cid = match track.cid.as_deref() {
                Some(c) if !c.is_empty() => c.to_string(),
                _ => {
                    let view = self.http.get_web_interface_view(bvid).await.ok()?;
                    let index = track.page_index.unwrap_or(1).max(1) - 1;
                    view.pointer(&format!("/data/pages/{index}/cid"))?
                        .as_i64()?
                        .to_string()
                }
            };
            let json = self.http.get_dash_playurl(bvid, &cid, 4048).await.ok()?;
            let quality = self
                .storage
                .get_app_setting_string("audioQuality")
                .unwrap_or_else(|| "auto".into());
            let candidates = extract_dash_audio_candidates(&json, &quality);
            return pick_preferred_host(&candidates, &preferred_host);
        }
        if track.track_type == "audio" {
            let sid = track.sid?;
            let user = self.storage.read_json("user-login-info").ok().flatten();
            let mid = user
                .as_ref()
                .and_then(|u| u.get("mid"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let vip = user
                .as_ref()
                .and_then(|u| u.get("vipStatus"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let json = self
                .http
                .get_audio_web_stream_url(&sid.to_string(), mid, vip)
                .await
                .ok()?;
            let cdns: Vec<String> = json
                .pointer("/data/cdns")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            return pick_preferred_host(&cdns, &preferred_host);
        }
        None
    }
}

fn is_bili_url_still_valid(url: &str) -> bool {
    if let Ok(parsed) = url::Url::parse(url) {
        for (k, v) in parsed.query_pairs() {
            if k == "deadline" {
                if let Ok(dl) = v.parse::<i64>() {
                    return chrono::Utc::now().timestamp() + 10 < dl;
                }
            }
        }
    }
    false
}

fn extract_dash_audio_candidates(json: &serde_json::Value, quality: &str) -> Vec<String> {
    let pick_stream = |stream: &serde_json::Value| -> Vec<String> {
        let mut out = Vec::new();
        for key in ["baseUrl", "base_url"] {
            if let Some(u) = stream.get(key).and_then(|v| v.as_str()) {
                if !u.is_empty() && !out.contains(&u.to_string()) {
                    out.push(u.to_string());
                }
            }
        }
        for key in ["backupUrl", "backup_url"] {
            if let Some(arr) = stream.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(u) = item.as_str() {
                        if !u.is_empty() && !out.contains(&u.to_string()) {
                            out.push(u.to_string());
                        }
                    }
                }
            }
        }
        out
    };
    if matches!(quality, "auto" | "lossless") {
        for path in ["/data/dash/flac/audio", "/data/dash/dolby/audio/0"] {
            if let Some(stream) = json.pointer(path) {
                let urls = pick_stream(stream);
                if !urls.is_empty() {
                    return urls;
                }
            }
        }
    }
    if let Some(audios) = json.pointer("/data/dash/audio").and_then(|v| v.as_array()) {
        let mut sorted: Vec<_> = audios.iter().collect();
        sorted.sort_by_key(|a| {
            std::cmp::Reverse((
                a["bandwidth"].as_u64().unwrap_or(0),
                [30257, 30216, 30259, 30260, 30232, 30280, 30250, 30251]
                    .iter()
                    .position(|id| Some(*id) == a["id"].as_u64()),
            ))
        });
        let last = sorted.len().saturating_sub(1);
        let index = match quality {
            "low" => last,
            "medium" => last / 2,
            _ => 0,
        };
        if let Some(stream) = sorted.get(index) {
            return pick_stream(stream);
        }
    }
    Vec::new()
}

fn pick_preferred_host(candidates: &[String], preferred_host: &str) -> Option<String> {
    if !preferred_host.is_empty() {
        if let Some(found) = candidates.iter().find(|u| {
            url::Url::parse(u)
                .ok()
                .and_then(|p| p.host_str().map(|h| h == preferred_host))
                .unwrap_or(false)
        }) {
            return Some(found.clone());
        }
    }
    candidates.first().cloned()
}

fn is_bili_media(src: &str) -> bool {
    url::Url::parse(src)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| {
            ["bilibili.com", "bilivideo.com", "bilivideo.cn"]
                .iter()
                .any(|domain| &host == domain || host.ends_with(&format!(".{domain}")))
        })
}

struct Media {
    input: mpv::Input,
    spectrum_src: String,
    feed: Option<Feed>,
}

impl Media {
    fn file(file: File, path: String) -> Self {
        Self {
            input: mpv::Input::file(file),
            spectrum_src: path,
            feed: None,
        }
    }
    fn stream(reader: HttpAudio, url: String) -> Self {
        let len = reader.byte_len();
        Self {
            input: mpv::Input::new(reader, len),
            spectrum_src: url,
            feed: None,
        }
    }
}

fn open_media_source(
    engine: &AudioEngineHandle,
    src: &str,
    lease: &mut Lease,
) -> Result<Media, String> {
    if let Some(rest) = src.strip_prefix("biu-webdav://audio/") {
        let (list_id, track_id) = rest.split_once('/').ok_or("无效的 WebDAV 链接")?;
        let (client, track, cache_audio) = engine.webdav.open_track(list_id, track_id)?;
        let ver = track_version(&track);
        if cache_audio {
            if let Some((cached, file)) = engine
                .webdav
                .cached_audio_path(&ver, track.size)
                .and_then(|path| File::open(&path).ok().map(|file| (path, file)))
            {
                return Ok(Media::file(file, cached.to_string_lossy().into_owned()));
            }
        }
        let reader = lease
            .open(
                client,
                track.path,
                track.size,
                &ver,
                cache_audio.then_some(&engine.webdav.cache),
            )
            .map_err(|err| format!("无法读取 WebDAV 音频: {err}"))?;
        return Ok(Media {
            feed: Some(reader.feed.clone()),
            input: mpv::Input::webdav(reader),
            spectrum_src: src.to_owned(),
        });
    }

    #[cfg(target_os = "android")]
    if src.starts_with("content://") {
        return Ok(Media::file(
            crate::android::open_document(src)?,
            src.to_owned(),
        ));
    }

    if src.starts_with("http://") || src.starts_with("https://") {
        return Ok(Media::stream(open_http(engine, src)?, src.to_owned()));
    }
    let path = if src.starts_with("file://") {
        file_url_to_path_candidates(src)
            .into_iter()
            .find(|path| path.is_file())
            .ok_or("找不到本地音频文件")?
    } else {
        PathBuf::from(src)
    };
    if !path.is_file() {
        return Err("不支持的音频源".into());
    }
    let file = File::open(&path).map_err(|e| format!("无法打开本地音频文件: {e}"))?;
    Ok(Media::file(file, path.to_string_lossy().into_owned()))
}

fn open_http(engine: &AudioEngineHandle, src: &str) -> Result<HttpAudio, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    if is_bili_media(src) {
        headers.insert(
            REFERER,
            reqwest::header::HeaderValue::from_static(BILI_REFERER),
        );
        headers.insert(
            ORIGIN,
            reqwest::header::HeaderValue::from_static(BILI_ORIGIN),
        );
    }
    HttpAudio::open(engine.http.media_client(false)?, src.to_owned(), headers)
        .map_err(|err| format!("无法读取音频: {err}"))
}

fn millis(secs: f64) -> u64 {
    (secs.max(0.0) * 1000.0).round() as u64
}

fn playback_failed(engine: &AudioEngineHandle, gen: u64, message: String) {
    let timeline = {
        let mut active = engine.core.active.lock();
        if engine.core.generation.load(Ordering::SeqCst) != gen {
            return;
        }
        *active = false;
        engine.core.is_playing.store(false, Ordering::SeqCst);
        engine.core.timeline.load(Ordering::SeqCst)
    };
    engine.save_progress();
    engine.emit_state();
    if let Some(app) = engine.app_handle.read().as_ref() {
        let _ = app.emit(
            "audio://error",
            serde_json::json!({"code": 3, "message": message, "timeline":timeline}),
        );
    }
}

type Ready = std::sync::mpsc::SyncSender<Result<(), String>>;

fn run_player(
    engine: &Arc<AudioEngineHandle>,
    gen: u64,
    src: &str,
    mut offset: f64,
    ready: &mut Option<Ready>,
    mut lease: Lease,
) -> Result<(), String> {
    let core = &engine.core;
    let current = || core.generation.load(Ordering::SeqCst) == gen;
    while current() {
        let Media {
            input,
            spectrum_src,
            feed,
        } = open_media_source(engine, src, &mut lease)?;
        if !current() {
            break;
        }
        let app = engine.app_handle.read().clone();
        let mut controls = core.controls();
        let player = mpv::Player::start(app.as_ref(), input, offset, controls)?;
        let mut started = false;
        let mut seeking = false;
        let mut last_position = Instant::now();
        let mut spectrum = spectrum::Spectrum::default();

        loop {
            if !current() {
                return Ok(());
            }
            let next = core.controls();
            if next != controls {
                player.controls(Some(controls), next)?;
                controls = next;
            }
            if started && !seeking {
                let target = {
                    let _guard = core.active.lock();
                    if !current() {
                        return Ok(());
                    }
                    core.seek_target_ms.swap(u64::MAX, Ordering::SeqCst)
                };
                if target != u64::MAX {
                    player.seek(target as f64 / 1000.0)?;
                    seeking = true;
                }
            }
            let event = player.poll()?;
            if !current() {
                return Ok(());
            }
            let restarting_loop = !started && ready.is_none();
            let restart = match event {
                mpv::Event::End => {
                    if !started {
                        return Err("未读取到音频数据".into());
                    }
                    break;
                }
                mpv::Event::Restart => true,
                mpv::Event::Tick => false,
            };
            if restart
                || (started
                    && !seeking
                    && !controls.paused
                    && last_position.elapsed() >= Duration::from_millis(70))
            {
                let position = player.position();
                let duration = if restart || core.duration_ms.load(Ordering::Relaxed) == 0 {
                    player.duration()
                } else {
                    None
                };
                last_position = Instant::now();
                let mut active = core.active.lock();
                if !current() {
                    return Ok(());
                }
                if let Some(duration) = duration {
                    core.duration_ms.store(millis(duration), Ordering::SeqCst);
                }
                // A seek updates the UI immediately. Ignore samples from the old
                // position until mpv confirms playback has restarted.
                if let Some(pos) = position {
                    if core.seek_target_ms.load(Ordering::SeqCst) == u64::MAX {
                        core.position_ms.store(millis(pos), Ordering::SeqCst);
                    }
                }
                if restart {
                    seeking = false;
                    started = true;
                    *active = true;
                    if let Some(tx) = ready.take() {
                        let _ = tx.send(Ok(()));
                    }
                }
            }
            if restart && restarting_loop && src.starts_with("biu-webdav://audio/") {
                engine.emit_state();
            }
            if started && !seeking {
                spectrum.update(engine, &spectrum_src, feed.as_ref());
            }
        }
        drop(spectrum);
        drop(player);
        if !current() {
            return Ok(());
        }
        if !core.looping.load(Ordering::Relaxed) {
            engine.on_track_ended(gen);
            return Ok(());
        }
        engine.finish_play_report();
        let timeline = {
            let mut active = core.active.lock();
            if !current() {
                return Ok(());
            }
            *active = false;
            core.position_ms.store(0, Ordering::SeqCst);
            core.timeline.fetch_add(1, Ordering::SeqCst) + 1
        };
        offset = 0.0;
        engine.emit_state();
        if let Some(app) = app.as_ref() {
            let _ = app.emit(
                "audio://ended",
                serde_json::json!({ "looped": true, "timeline": timeline }),
            );
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn create_hidden_message_hwnd() -> Option<*mut std::ffi::c_void> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, RegisterClassW, WINDOW_EX_STYLE, WINDOW_STYLE, WNDCLASSW,
    };

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    let class_name: Vec<u16> = "BiuBiuSmtcHiddenWindow\0".encode_utf16().collect();
    unsafe {
        let hinstance = GetModuleHandleW(None).ok()?;
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_name.as_ptr()),
            PCWSTR(class_name.as_ptr()),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            None,
            None,
            hinstance,
            None,
        )
        .ok()?;
        Some(hwnd.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_updates_keep_the_queue_and_consume_next_without_copying_tracks() {
        let mut queue = NativeQueueSnapshot::default();
        let cursor = || {
            serde_json::from_value::<NativeQueueSnapshot>(serde_json::json!({
                "playId":"b", "playMode":PLAY_MODE_RANDOM, "randomOffset":1,
                "shouldKeepPagesOrderInRandomPlayMode":false
            }))
            .unwrap()
        };
        assert!(!queue.apply(cursor()));
        assert!(queue.list.is_none());
        assert!(queue.apply(
            serde_json::from_value(serde_json::json!({
                "list":[
                    {"id":"a","type":"audio","title":"A","source":"local","audioUrl":"file:///a"},
                    {"id":"b","type":"audio","title":"B","source":"webdav","webDavListId":"remote"}
                ],
                "playId":"a","nextId":"b","playMode":PLAY_MODE_LOOP,
                "shouldKeepPagesOrderInRandomPlayMode":true
            }))
            .unwrap()
        ));
        let allocation = queue.tracks().as_ptr();
        assert!(queue.apply(cursor()));
        assert_eq!(queue.tracks().as_ptr(), allocation);
        assert_eq!(queue.play_id.as_deref(), Some("b"));
        assert_eq!(queue.next_id, None);
        assert_eq!(queue.play_mode, PLAY_MODE_RANDOM);
        assert!(!queue.should_keep_pages_order_in_random_play_mode);
        assert_eq!(queue.random_offset, Some(1));
        assert_eq!(
            queue.upcoming().unwrap().audio_url.as_deref(),
            Some("file:///a")
        );

        assert!(queue.apply(
            serde_json::from_value(serde_json::json!({
                "list":[], "playMode":PLAY_MODE_LOOP, "shouldKeepPagesOrderInRandomPlayMode":true
            }))
            .unwrap()
        ));
        assert!(queue.tracks().is_empty());
        assert!(queue.list.is_some());
        assert_eq!(queue.play_id, None);
        assert_eq!(queue.random_offset, None);
        assert!(queue.upcoming().is_none());
    }

    #[test]
    fn unselected_backup_replaces_the_resume_record_but_controls_do_not() {
        let mut update = NativeQueueSnapshot::default();
        assert!(!update.clears_resume());
        update.list = Some(Vec::new());
        assert!(update.clears_resume());
        update.list = Some(
            serde_json::from_value(serde_json::json!([
                {"id":"restored", "type":"audio", "title":"Restored"}
            ]))
            .unwrap(),
        );
        assert!(update.clears_resume());
        update.play_id = Some("restored".into());
        assert!(!update.clears_resume());
    }

    #[test]
    fn prefetch_follows_the_real_queue_and_never_changes_play_id() {
        let mut queue: NativeQueueSnapshot = serde_json::from_value(serde_json::json!({
            "list": (["a", "b", "c"].map(|id| serde_json::json!({"id":id,"type":"audio","title":id,"source":"webdav","webDavListId":"list"}))),
            "playId":"a","playMode":PLAY_MODE_LOOP, "shouldKeepPagesOrderInRandomPlayMode":true
        })).unwrap();
        assert_eq!(queue.upcoming().unwrap().id, "b");
        queue.play_mode = PLAY_MODE_RANDOM;
        queue.random_offset = Some(2);
        assert_eq!(queue.upcoming().unwrap().id, "c");
        assert_eq!(queue.next_index(0), 2);
        queue.next_id = Some("b".into());
        assert_eq!(queue.upcoming().unwrap().id, "b");
        assert_eq!(queue.play_id.as_deref(), Some("a"));
        queue.next_id = None;
        queue.play_id = Some("c".into());
        queue.play_mode = PLAY_MODE_SEQUENCE;
        assert!(queue.upcoming().is_none());
        queue.play_mode = PLAY_MODE_SINGLE;
        assert!(queue.upcoming().is_none());
        queue.play_mode = PLAY_MODE_LOOP;
        assert_eq!(queue.upcoming().unwrap().id, "a");
    }

    #[test]
    fn background_playback_honors_frontend_quality_and_mirrors() {
        let data = serde_json::json!({"data":{"dash":{"dolby":{"audio":[{"baseUrl":"dolby"}]},
            "audio":[{"bandwidth":20,"base_url":"medium"},{"bandwidth":30,"baseUrl":"high","backupUrl":["https://backup.example/a"]},{"bandwidth":10,"baseUrl":"low"}]}}});
        for (quality, want) in [
            ("auto", "dolby"),
            ("lossless", "dolby"),
            ("high", "high"),
            ("medium", "medium"),
            ("low", "low"),
        ] {
            assert_eq!(extract_dash_audio_candidates(&data, quality)[0], want);
        }
        assert_eq!(
            pick_preferred_host(
                &extract_dash_audio_candidates(&data, "high"),
                "backup.example"
            )
            .as_deref(),
            Some("https://backup.example/a")
        );
    }
}
