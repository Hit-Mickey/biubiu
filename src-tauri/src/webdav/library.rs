use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::stream::{self, StreamExt};
use parking_lot::{Mutex, RwLock};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, Semaphore};

use crate::artwork::remote_thumbnail;
use crate::bili_http::BiliHttpClient;
use crate::storage::StorageManager;

use super::cache::WebDavCache;
use super::client::{
    normalize_webdav_url, read_limited_bytes, relative_folder, resolve_webdav_directory,
    WebDavClient, WebDavHttpError,
};
use super::crypto::{decrypt_secret, encrypt_secret};
use super::metadata::{
    file_stem_and_ext, find_sidecars, image_mime_for_ext, is_supported_audio_ext, read_cover_file,
    read_lyric_file, read_remote_audio_tags, Cover, ParsedAudioTags, StoredTrack, TagPurpose,
};

const MAX_BACKUP_BYTES: usize = 8 * 1024 * 1024;
const TAG_CONCURRENCY: usize = 4;
const TAG_BATCH_SIZE: usize = 32;
const TAG_SAVE_INTERVAL: Duration = Duration::from_secs(5);
const TAG_SAVE_BATCHES: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavListConfig {
    pub name: String,
    pub url: String,
    pub username: String,
    pub directory: String,
    pub include_subdirectories: bool,
    pub lazy_metadata: bool,
    pub remove_remote_files: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavListInput {
    pub id: Option<String>,
    pub name: String,
    pub url: String,
    pub username: String,
    pub password: Option<String>,
    pub directory: String,
    pub include_subdirectories: bool,
    pub lazy_metadata: bool,
    pub remove_remote_files: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavTrackPublic {
    pub id: String,
    pub title: String,
    pub filename: String,
    pub folder: String,
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disc: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lossless: Option<bool>,
    pub has_cover: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavListPublic {
    pub id: String,
    pub name: String,
    pub url: String,
    pub username: String,
    pub directory: String,
    pub include_subdirectories: bool,
    pub lazy_metadata: bool,
    pub remove_remote_files: bool,
    pub tracks: Vec<WebDavTrackPublic>,
    pub synced_at: i64,
    pub has_password: bool,
    pub is_syncing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPreferences {
    #[serde(default)]
    pub cache_audio: bool,
    #[serde(default)]
    pub debug_log: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavLibraryPublic {
    pub lists: Vec<WebDavListPublic>,
    pub preferences: WebDavPreferences,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebDavTagsUpdate<'a> {
    list_id: &'a str,
    synced_at: i64,
    tracks: &'a [WebDavTrackPublic],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRemoveResult {
    pub removed: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebDavListResult {
    pub id: String,
    pub password_session_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupTarget {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredList {
    id: String,
    name: String,
    url: String,
    username: String,
    directory: String,
    include_subdirectories: bool,
    lazy_metadata: bool,
    remove_remote_files: bool,
    #[serde(default)]
    tracks: Vec<StoredTrack>,
    #[serde(default)]
    hidden_ids: Vec<String>,
    #[serde(default)]
    synced_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LibraryData {
    #[serde(default)]
    lists: Vec<StoredList>,
    #[serde(default)]
    passwords: HashMap<String, String>,
    #[serde(default)]
    preferences: WebDavPreferences,
}

pub struct WebDavManager {
    storage: Arc<StorageManager>,
    http: Arc<BiliHttpClient>,
    pub(crate) cache: WebDavCache,
    data: RwLock<LibraryData>,
    session_passwords: RwLock<HashMap<String, String>>,
    syncing: Mutex<HashMap<String, broadcast::Sender<Result<(), String>>>>,
    tag_batches: Mutex<HashMap<String, u64>>,
    next_tag_batch: AtomicU64,
    tags_dirty: AtomicBool,
    pub(crate) playback: super::playback::Playback,
    errors: Mutex<HashMap<String, String>>,
    cover_cache: Mutex<HashMap<String, Cover>>,
    thumbnail_requests: Semaphore,
    app_handle: RwLock<Option<AppHandle>>,
}

fn digest_parts(parts: &[&str]) -> String {
    hex::encode(Sha256::digest(
        serde_json::to_vec(parts).expect("JSON strings"),
    ))
}

pub fn track_version(track: &StoredTrack) -> String {
    let parts = (&track.id, &track.etag, track.size, track.modified_at);
    hex::encode(Sha256::digest(
        serde_json::to_vec(&parts).expect("JSON track version"),
    ))
}

fn password_key(url: &str, username: &str) -> String {
    digest_parts(&[url, username])
}

fn cover_version(track: &StoredTrack) -> String {
    if let Some(version) = &track.sidecar_version {
        return version.clone();
    }
    let version = track
        .tags_version
        .clone()
        .unwrap_or_else(|| track_version(track));
    match &track.cover_path {
        Some(path) => digest_parts(&[&version, path]),
        None => version,
    }
}

fn to_public_track(t: &StoredTrack) -> WebDavTrackPublic {
    WebDavTrackPublic {
        id: t.id.clone(),
        title: t.title.clone(),
        filename: t.filename.clone(),
        folder: t.folder.clone(),
        format: t.format.clone(),
        size: t.size,
        created_at: t.created_at,
        modified_at: t.modified_at,
        artist: t.artist.clone(),
        album: t.album.clone(),
        duration: t.duration,
        year: t.year,
        disc: t.disc,
        track: t.track,
        lossless: t.lossless,
        has_cover: t.has_cover,
        cover_version: t
            .has_cover
            .then(|| cover_version(t).chars().take(16).collect()),
    }
}

impl WebDavManager {
    pub fn new(storage: Arc<StorageManager>, http: Arc<BiliHttpClient>) -> Self {
        let cache = WebDavCache::new(storage.data_dir());
        let data = storage
            .read_json_as::<LibraryData>("webdav")
            .ok()
            .flatten()
            .unwrap_or_default();
        Self {
            storage,
            http,
            cache,
            data: RwLock::new(data),
            session_passwords: RwLock::new(HashMap::new()),
            syncing: Mutex::new(HashMap::new()),
            tag_batches: Mutex::new(HashMap::new()),
            next_tag_batch: AtomicU64::new(0),
            tags_dirty: AtomicBool::new(false),
            playback: Default::default(),
            errors: Mutex::new(HashMap::new()),
            cover_cache: Mutex::new(HashMap::new()),
            thumbnail_requests: Semaphore::new(2),
            app_handle: RwLock::new(None),
        }
    }

    pub fn set_app_handle(&self, handle: AppHandle) {
        *self.app_handle.write() = Some(handle);
    }

    fn emit_change(&self, removed: &[String]) {
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit("webdav://change", removed);
        }
    }

    fn save_snapshot(&self) {
        if self
            .storage
            .write_json_snapshot("webdav", || serde_json::to_vec_pretty(&*self.data.read()))
            .is_err()
        {
            self.tags_dirty.store(true, Ordering::Release);
        }
    }

    pub(crate) fn flush_tags(&self) {
        if self.tags_dirty.swap(false, Ordering::AcqRel) {
            self.save_snapshot();
        }
    }

    fn persist(&self, removed: &[String]) {
        self.tags_dirty.store(false, Ordering::Release);
        self.save_snapshot();
        self.emit_change(removed);
    }

    fn emit_tags(&self, list_id: &str, synced_at: i64, tracks: &[WebDavTrackPublic]) {
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit_to(
                "main",
                "webdav://tags",
                WebDavTagsUpdate {
                    list_id,
                    synced_at,
                    tracks,
                },
            );
        }
    }

    fn resolve_password(&self, url: &str, username: &str) -> String {
        let key = password_key(url, username);
        if let Some(p) = self.session_passwords.read().get(&key) {
            return p.clone();
        }
        let encrypted = self.data.read().passwords.get(&key).cloned();
        if let Some(enc) = encrypted {
            if let Ok(plain) = decrypt_secret(&enc) {
                return self
                    .session_passwords
                    .write()
                    .entry(key)
                    .or_insert(plain)
                    .clone();
            }
        }
        String::new()
    }

    fn build_client(
        &self,
        url: &str,
        username: &str,
        password: &str,
    ) -> Result<WebDavClient, String> {
        WebDavClient::new(self.http.no_redirect_client(), url, username, password)
    }

    pub fn list_ids(&self) -> Vec<String> {
        self.data
            .read()
            .lists
            .iter()
            .map(|list| list.id.clone())
            .collect()
    }

    fn remember_cover(&self, version: &str, image: &Cover) {
        const MAX_BYTES: usize = 8 * 1024 * 1024;
        if image.1.len() > MAX_BYTES {
            return;
        }
        let mut cache = self.cover_cache.lock();
        if cache.contains_key(version) {
            return;
        }
        if cache.len() >= 64
            || cache.values().map(|(_, bytes)| bytes.len()).sum::<usize>() + image.1.len()
                > MAX_BYTES
        {
            cache.clear();
        }
        cache.insert(version.to_owned(), image.clone());
    }

    pub fn get_library(&self) -> WebDavLibraryPublic {
        self.library_view(None)
    }

    // Queue repair needs all lists. The library page needs only one list's tracks.
    pub fn library_view(&self, selected: Option<&str>) -> WebDavLibraryPublic {
        let data = self.data.read();
        let selected = selected.and_then(|id| {
            data.lists
                .iter()
                .find(|l| l.id == id)
                .or_else(|| data.lists.first())
        });
        let sess = self.session_passwords.read();
        let syncing = self.syncing.lock();
        let errors = self.errors.lock();
        let lists = data
            .lists
            .iter()
            .map(|l| {
                let tracks = if selected.is_none_or(|s| s.id == l.id) {
                    let hidden: HashSet<&str> = l.hidden_ids.iter().map(String::as_str).collect();
                    l.tracks
                        .iter()
                        .filter(|t| !hidden.contains(t.id.as_str()))
                        .map(to_public_track)
                        .collect()
                } else {
                    Vec::new()
                };
                let key = password_key(&l.url, &l.username);
                let has_password = data.passwords.contains_key(&key) || sess.contains_key(&key);
                WebDavListPublic {
                    id: l.id.clone(),
                    name: l.name.clone(),
                    url: l.url.clone(),
                    username: l.username.clone(),
                    directory: l.directory.clone(),
                    include_subdirectories: l.include_subdirectories,
                    lazy_metadata: l.lazy_metadata,
                    remove_remote_files: l.remove_remote_files,
                    tracks,
                    synced_at: l.synced_at,
                    has_password,
                    is_syncing: syncing.contains_key(&l.id),
                    error: errors.get(&l.id).cloned(),
                }
            })
            .collect();
        WebDavLibraryPublic {
            lists,
            preferences: data.preferences.clone(),
        }
    }

    pub fn get_preferences(&self) -> WebDavPreferences {
        self.data.read().preferences.clone()
    }

    pub fn set_preferences(&self, preferences: WebDavPreferences) {
        if !preferences.cache_audio {
            self.cache.invalidate_writers();
        }
        self.data.write().preferences = preferences;
        self.persist(&[]);
    }

    pub fn clear_cache(&self) -> Result<(), String> {
        self.playback.discard();
        self.cover_cache.lock().clear();
        self.storage.clear_webdav_thumbnails();
        self.cache.clear()
    }

    pub fn get_backup_targets(&self) -> Vec<BackupTarget> {
        self.data
            .read()
            .lists
            .iter()
            .map(|l| BackupTarget {
                id: l.id.clone(),
                name: l.name.clone(),
            })
            .collect()
    }

    fn list_config(&self, id: &str) -> Result<WebDavListConfig, String> {
        self.data
            .read()
            .lists
            .iter()
            .find(|l| l.id == id)
            .map(|list| WebDavListConfig {
                name: list.name.clone(),
                url: list.url.clone(),
                username: list.username.clone(),
                directory: list.directory.clone(),
                include_subdirectories: list.include_subdirectories,
                lazy_metadata: list.lazy_metadata,
                remove_remote_files: list.remove_remote_files,
            })
            .ok_or_else(|| "未找到对应的 WebDAV 列表".to_string())
    }

    pub async fn test_list(&self, input: WebDavListInput) -> Result<(), String> {
        let url = normalize_webdav_url(&input.url)?;
        let username = input.username.trim().to_string();
        let password = match input.password {
            Some(p) if !p.is_empty() => p,
            _ => self.resolve_password(&url, &username),
        };
        let client = self.build_client(&url, &username, &password)?;
        let dir = resolve_webdav_directory(&client.base, &input.directory);
        client.list(&dir).await.map_err(|e| e.message)?;
        Ok(())
    }

    pub async fn save_list(
        self: &Arc<Self>,
        input: WebDavListInput,
    ) -> Result<SaveWebDavListResult, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("请填写列表名称".to_string());
        }
        let url = normalize_webdav_url(&input.url)?;
        let username = input.username.trim().to_string();
        let directory = input.directory.trim().to_string();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let mut password_session_only = false;
        if let Some(pwd) = input.password {
            if !pwd.is_empty() {
                let key = password_key(&url, &username);
                self.session_passwords
                    .write()
                    .insert(key.clone(), pwd.clone());
                match encrypt_secret(&pwd) {
                    Ok(enc) => {
                        let previous = self.data.write().passwords.insert(key, enc);
                        if let Some(reference) = previous {
                            super::crypto::forget_secret(&reference);
                        }
                    }
                    Err(_) => {
                        password_session_only = true;
                    }
                }
            }
        }

        {
            let mut data = self.data.write();
            if let Some(existing) = data.lists.iter_mut().find(|l| l.id == id) {
                existing.name = name;
                existing.url = url;
                existing.username = username;
                existing.directory = directory;
                existing.include_subdirectories = input.include_subdirectories;
                existing.lazy_metadata = input.lazy_metadata;
                existing.remove_remote_files = input.remove_remote_files;
            } else {
                data.lists.push(StoredList {
                    id: id.clone(),
                    name,
                    url,
                    username,
                    directory,
                    include_subdirectories: input.include_subdirectories,
                    lazy_metadata: input.lazy_metadata,
                    remove_remote_files: input.remove_remote_files,
                    tracks: Vec::new(),
                    hidden_ids: Vec::new(),
                    synced_at: 0,
                });
            }
        }
        self.playback.discard();
        self.persist(&[]);
        self.tag_batches.lock().remove(&id);

        let this = self.clone();
        let refresh_id = id.clone();
        tauri::async_runtime::spawn(async move {
            let _ = this.refresh_list(&refresh_id).await;
        });

        Ok(SaveWebDavListResult {
            id,
            password_session_only,
        })
    }

    pub async fn refresh_list(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let list = self.list_config(id)?;
        let waiter = {
            let mut s = self.syncing.lock();
            if let Some(existing) = s.get(id) {
                Some(existing.subscribe())
            } else {
                let (tx, _) = broadcast::channel(1);
                s.insert(id.to_string(), tx);
                None
            }
        };
        if let Some(mut rx) = waiter {
            return rx.recv().await.unwrap_or(Ok(()));
        }
        self.errors.lock().remove(id);
        self.emit_change(&[]);

        let password = self.resolve_password(&list.url, &list.username);
        let result = self.scan_list(id, &list, &password).await;

        let tx = self.syncing.lock().remove(id);
        match result {
            Ok(mut new_tracks) => {
                let should_read_tags = !list.lazy_metadata;
                let removed_ids = {
                    let mut data = self.data.write();
                    if let Some(target) = data.lists.iter_mut().find(|l| l.id == id) {
                        let removed = reuse_tags(&mut target.tracks, &mut new_tracks);
                        std::mem::swap(&mut target.tracks, &mut new_tracks);
                        target.hidden_ids.clear();
                        target.synced_at = chrono::Utc::now().timestamp_millis();
                        removed
                    } else {
                        Vec::new()
                    }
                };
                drop(new_tracks);
                self.persist(&removed_ids);
                if let Some(tx) = tx {
                    let _ = tx.send(Ok(()));
                }
                if should_read_tags {
                    self.spawn_tag_reader(id.to_string());
                } else {
                    self.tag_batches.lock().remove(id);
                }
                Ok(())
            }
            Err(err) => {
                self.errors.lock().insert(id.to_string(), err.clone());
                self.emit_change(&[]);
                if let Some(tx) = tx {
                    let _ = tx.send(Err(err.clone()));
                }
                Err(err)
            }
        }
    }

    async fn scan_list(
        &self,
        id: &str,
        list: &WebDavListConfig,
        password: &str,
    ) -> Result<Vec<StoredTrack>, String> {
        let client = self.build_client(&list.url, &list.username, password)?;
        let root_dir = resolve_webdav_directory(&client.base, &list.directory);

        let mut queue = vec![(root_dir.clone(), 0)];
        let mut visited = HashSet::new();
        let mut tracks: Vec<StoredTrack> = Vec::new();

        while let Some((dir, depth)) = queue.pop() {
            if !visited.insert(dir.clone()) {
                continue;
            }
            let entries = client.list(&dir).await.map_err(|e| e.message)?;
            let sidecars = find_sidecars(&entries);
            // A folder cover can change without any change to the audio files.
            let covers: HashMap<_, _> = entries
                .iter()
                .filter(|e| {
                    !e.collection
                        && e.filename
                            .rsplit_once('.')
                            .and_then(|(_, ext)| image_mime_for_ext(ext))
                            .is_some()
                })
                .map(|e| {
                    let key = (
                        id,
                        &list.url,
                        &list.username,
                        &e.path,
                        &e.etag,
                        e.size,
                        e.modified_at,
                    );
                    (
                        e.path.clone(),
                        hex::encode(Sha256::digest(
                            serde_json::to_vec(&key).expect("JSON cover version"),
                        )),
                    )
                })
                .collect();

            for entry in entries {
                if entry.collection {
                    if list.include_subdirectories && depth < 5 {
                        queue.push((entry.path, depth + 1));
                    }
                    continue;
                }
                let (stem, ext) = file_stem_and_ext(&entry.filename);
                if entry.size == Some(0) || !is_supported_audio_ext(&ext) {
                    continue;
                }
                let track_id = digest_parts(&[id, &list.url, &list.username, &entry.path]);
                let folder = relative_folder(&root_dir, &entry.path);
                let (cover_path, lyric_path) =
                    sidecars.get(&entry.path).cloned().unwrap_or((None, None));

                tracks.push(StoredTrack {
                    id: track_id,
                    path: entry.path,
                    title: stem,
                    filename: entry.filename,
                    folder,
                    format: ext,
                    size: entry.size,
                    created_at: entry.created_at,
                    modified_at: entry.modified_at,
                    etag: entry.etag,
                    artist: None,
                    album: None,
                    duration: None,
                    year: None,
                    disc: None,
                    track: None,
                    lossless: None,
                    has_cover: cover_path.is_some(),
                    sidecar_version: cover_path
                        .as_ref()
                        .and_then(|path| covers.get(path))
                        .cloned(),
                    cover_path,
                    lyric_path,
                    tags_version: None,
                    metadata_parsed: false,
                });
            }
        }

        tracks.sort_by(|a, b| a.folder.cmp(&b.folder).then(a.filename.cmp(&b.filename)));

        Ok(tracks)
    }

    fn spawn_tag_reader(self: &Arc<Self>, list_id: String) {
        let Ok(list) = self.list_config(&list_id) else {
            self.tag_batches.lock().remove(&list_id);
            return;
        };
        if list.lazy_metadata {
            self.tag_batches.lock().remove(&list_id);
            return;
        }
        let pending = {
            let data = self.data.read();
            let Some(target) = data.lists.iter().find(|l| l.id == list_id) else {
                return;
            };
            target
                .tracks
                .iter()
                .enumerate()
                .filter(|(_, track)| {
                    track
                        .tags_version
                        .as_ref()
                        .is_none_or(|v| v != &track_version(track))
                })
                .map(|(index, track)| (index, track.id.clone()))
                .collect::<Vec<_>>()
        };
        if pending.is_empty() {
            self.tag_batches.lock().remove(&list_id);
            return;
        }
        let password = self.resolve_password(&list.url, &list.username);
        let Ok(client) = self.build_client(&list.url, &list.username, &password) else {
            return;
        };
        let batch_id = self.next_tag_batch.fetch_add(1, Ordering::SeqCst) + 1;
        self.tag_batches.lock().insert(list_id.clone(), batch_id);

        let this = self.clone();
        tokio::spawn(async move {
            let mut last_save = Instant::now();
            let mut dirty_batches = 0;
            for chunk in pending.chunks(TAG_BATCH_SIZE) {
                if this.tag_batches.lock().get(&list_id) != Some(&batch_id) {
                    return;
                }
                // Keep IDs for future batches, and only clone tracks that are about to be read.
                let batch = {
                    let data = this.data.read();
                    let Some(target) = data.lists.iter().find(|l| l.id == list_id) else {
                        return;
                    };
                    chunk
                        .iter()
                        .filter_map(|(index, id)| {
                            let index = track_index(&target.tracks, *index, id)?;
                            Some((index, target.tracks[index].clone()))
                        })
                        .collect::<Vec<_>>()
                };
                let client_ref = &client;
                let storage = &this.storage;
                let updates: Vec<_> = stream::iter(batch)
                    .map(|(index, track)| async move {
                        let ver = track_version(&track);
                        let mut parsed =
                            read_remote_audio_tags(client_ref, &track, TagPurpose::Metadata)
                                .await
                                .ok()?;
                        // Keep only the presence flag in the batch. Reuse the bytes we
                        // already fetched, so opening the list needs no second tag scan.
                        if let Some((_, bytes)) = parsed.cover.as_mut() {
                            if track.cover_path.is_none() {
                                remote_thumbnail(
                                    storage.clone(),
                                    format!("dav:{ver}"),
                                    std::mem::take(bytes),
                                    128,
                                )
                                .await;
                            } else {
                                *bytes = Default::default();
                            }
                        }
                        Some((index, track.id, ver, parsed))
                    })
                    .buffer_unordered(TAG_CONCURRENCY)
                    .filter_map(|item| async move { item })
                    .collect()
                    .await;
                if this.tag_batches.lock().get(&list_id) != Some(&batch_id) {
                    return;
                }
                let (synced_at, changed) = {
                    let mut data = this.data.write();
                    let Some(target) = data.lists.iter_mut().find(|l| l.id == list_id) else {
                        return;
                    };
                    let mut changed = Vec::with_capacity(updates.len());
                    for (index, id, ver, parsed) in updates {
                        let Some(index) = track_index(&target.tracks, index, &id) else {
                            continue;
                        };
                        let track = &mut target.tracks[index];
                        if track_version(track) == ver {
                            apply_parsed_tags(track, parsed, ver);
                            changed.push(to_public_track(track));
                        }
                    }
                    (target.synced_at, changed)
                };
                if !changed.is_empty() {
                    this.tags_dirty.store(true, Ordering::Release);
                    dirty_batches += 1;
                    this.emit_tags(&list_id, synced_at, &changed);
                }
                if dirty_batches >= TAG_SAVE_BATCHES || last_save.elapsed() >= TAG_SAVE_INTERVAL {
                    this.flush_tags();
                    dirty_batches = 0;
                    last_save = Instant::now();
                }
            }
            this.flush_tags();
            let mut batches = this.tag_batches.lock();
            if batches.get(&list_id) == Some(&batch_id) {
                batches.remove(&list_id);
            }
        });
    }

    pub fn delete_list(&self, id: &str) -> Result<(), String> {
        self.playback.discard();
        let removed: Vec<String> = {
            let mut data = self.data.write();
            let Some(pos) = data.lists.iter().position(|l| l.id == id) else {
                return Ok(());
            };
            let list = data.lists.remove(pos);
            list.tracks.into_iter().map(|t| t.id).collect()
        };
        self.tag_batches.lock().remove(id);
        self.errors.lock().remove(id);
        self.persist(&removed);
        Ok(())
    }

    pub async fn remove_tracks(
        &self,
        id: &str,
        track_ids: Vec<String>,
        delete_files: bool,
    ) -> Result<WebDavRemoveResult, String> {
        let mut target_set: HashSet<String> = track_ids.into_iter().collect();
        let mut removed = Vec::new();
        let mut first_error: Option<String> = None;

        // Capture the selected paths and their connection in a single read.
        let remote = {
            let data = self.data.read();
            let list = data
                .lists
                .iter()
                .find(|l| l.id == id)
                .ok_or("未找到对应的 WebDAV 列表")?;
            (delete_files && list.remove_remote_files).then(|| {
                let selected: Vec<_> = list
                    .tracks
                    .iter()
                    .filter_map(|track| {
                        target_set
                            .take(&track.id)
                            .map(|id| (id, track.path.clone()))
                    })
                    .collect();
                (list.url.clone(), list.username.clone(), selected)
            })
        };
        if let Some((url, username, selected)) = remote {
            drop(target_set);
            let password = self.resolve_password(&url, &username);
            let client = self.build_client(&url, &username, &password)?;
            for (track_id, path) in selected {
                match client.remove(&path).await {
                    Ok(()) => removed.push(track_id),
                    Err(err) => {
                        if first_error.is_none() {
                            first_error = Some(err);
                        }
                    }
                }
            }
            let rem_set: HashSet<&str> = removed.iter().map(|s| s.as_str()).collect();
            {
                let mut data = self.data.write();
                if let Some(l) = data.lists.iter_mut().find(|l| l.id == id) {
                    l.tracks.retain(|t| !rem_set.contains(t.id.as_str()));
                }
            }
        } else {
            let mut data = self.data.write();
            if let Some(l) = data.lists.iter_mut().find(|l| l.id == id) {
                removed.extend(
                    l.tracks
                        .iter()
                        .filter_map(|track| target_set.take(&track.id)),
                );
                let hidden: HashSet<_> = l.hidden_ids.iter().map(String::as_str).collect();
                let additions: Vec<_> = removed
                    .iter()
                    .filter(|id| !hidden.contains(id.as_str()))
                    .cloned()
                    .collect();
                l.hidden_ids.extend(additions);
            }
        }

        self.persist(&removed);
        Ok(WebDavRemoveResult {
            removed,
            error: first_error,
        })
    }

    pub async fn get_track_metadata(
        &self,
        list_id: &str,
        track_id: &str,
    ) -> Result<WebDavTrackPublic, String> {
        let (url, username, track, _) = self.track_details(list_id, track_id)?;

        let ver = track_version(&track);
        let already_parsed =
            track.tags_version.as_deref() == Some(ver.as_str()) || track.metadata_parsed;
        if !already_parsed {
            let password = self.resolve_password(&url, &username);
            let client = self.build_client(&url, &username, &password)?;
            if let Ok(parsed) = read_remote_audio_tags(&client, &track, TagPurpose::Metadata).await
            {
                return self.record_tags(list_id, track_id, ver, parsed);
            }
        }

        Ok(to_public_track(&track))
    }

    fn record_tags(
        &self,
        list_id: &str,
        track_id: &str,
        version: String,
        parsed: ParsedAudioTags,
    ) -> Result<WebDavTrackPublic, String> {
        if let Some(cover) = &parsed.cover {
            self.remember_cover(&version, cover);
        }
        let (synced_at, updated) = {
            let mut data = self.data.write();
            let list = data
                .lists
                .iter_mut()
                .find(|l| l.id == list_id)
                .ok_or("未找到对应的 WebDAV 列表")?;
            let current = list
                .tracks
                .iter_mut()
                .find(|t| t.id == track_id)
                .ok_or("未找到对应的 WebDAV 歌曲")?;
            if track_version(current) != version {
                return Ok(to_public_track(current));
            }
            let previous = current.metadata_parsed.then(|| to_public_track(current));
            apply_parsed_tags(current, parsed, version);
            let updated = to_public_track(current);
            if previous.as_ref() == Some(&updated) {
                return Ok(updated);
            }
            (list.synced_at, updated)
        };
        self.save_snapshot();
        self.emit_tags(list_id, synced_at, std::slice::from_ref(&updated));
        Ok(updated)
    }

    pub(crate) async fn playback_tags(
        &self,
        list_id: &str,
        track_id: &str,
        prefix: tokio::sync::oneshot::Receiver<Arc<Vec<u8>>>,
        duration: f64,
    ) -> Result<(WebDavTrackPublic, Option<String>), String> {
        use super::metadata::{parse_tags_from_bytes, playback_file};
        let (url, username, track, cache_audio) = self.track_details(list_id, track_id)?;
        let version = track_version(&track);
        let file = cache_audio
            .then(|| self.cached_audio_path(&version, track.size))
            .flatten();
        let mut parsed = if let Some(path) = file {
            tokio::task::spawn_blocking(move || playback_file(std::fs::File::open(path).ok()?))
                .await
                .ok()
                .flatten()
        } else if let Ok(Ok(bytes)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), prefix).await
        {
            let format = track.format.clone();
            tokio::task::spawn_blocking(move || {
                let (tags, ok) = parse_tags_from_bytes(&bytes, &format, TagPurpose::Playback);
                ok.then_some(tags)
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };
        // The stream may start at a seek position, or have artwork larger than its head.
        if parsed.is_none() {
            let client =
                self.build_client(&url, &username, &self.resolve_password(&url, &username))?;
            parsed = read_remote_audio_tags(&client, &track, TagPurpose::Playback)
                .await
                .ok();
        }
        let Some(mut tags) = parsed else {
            return Ok((to_public_track(&track), None));
        };
        if duration.is_finite() && duration > 0.0 {
            tags.duration = Some((duration * 100.0).round() / 100.0);
        }
        let lyrics = tags.lyrics.take().filter(|_| track.lyric_path.is_none());
        Ok((self.record_tags(list_id, track_id, version, tags)?, lyrics))
    }

    pub(crate) async fn track_thumbnail(&self, list_id: &str, track_id: &str) -> Option<Vec<u8>> {
        let (url, username, track, _) = self.track_details(list_id, track_id).ok()?;
        // A lazy list must not start probing unplayed audio just because it is visible.
        if !track.has_cover {
            return None;
        }
        let key = format!("dav:{}", cover_version(&track));
        if let Some(jpeg) = self.storage.thumbnail(&key) {
            return Some(jpeg);
        }
        let _permit = self.thumbnail_requests.acquire().await.ok()?;
        if let Some(jpeg) = self.storage.thumbnail(&key) {
            return Some(jpeg);
        }
        let (version, (_, bytes)) = self.fetch_cover(&url, &username, &track).await.ok()??;
        remote_thumbnail(self.storage.clone(), format!("dav:{version}"), bytes, 128).await
    }

    pub async fn get_track_cover(
        &self,
        list_id: &str,
        track_id: &str,
        edge: Option<u32>,
    ) -> Result<Option<Cover>, String> {
        let (url, username, track, _) = self.track_details(list_id, track_id)?;
        let edge = edge.filter(|n| matches!(n, 128 | 256));
        let key = |version: &str| match edge {
            Some(256) => format!("dav:256:{version}"),
            _ => format!("dav:{version}"),
        };
        if edge.is_some() {
            if let Some(jpeg) = self.storage.thumbnail(&key(&cover_version(&track))) {
                return Ok(Some(("image/jpeg".into(), jpeg.into())));
            }
        }
        let Some((version, image)) = self.fetch_cover(&url, &username, &track).await? else {
            return Ok(None);
        };
        self.remember_cover(&version, &image);
        // Keep the original for full screen and as a fallback for formats the
        // native thumbnail decoder cannot read.
        if let Some(size) = edge {
            if let Some(jpeg) =
                remote_thumbnail(self.storage.clone(), key(&version), image.1.clone(), size).await
            {
                return Ok(Some(("image/jpeg".into(), jpeg.into())));
            }
        }
        Ok(Some(image))
    }

    // Only playback keeps full-size artwork in memory. A failed sidecar request
    // must not cache this track's own picture as the whole folder's cover.
    async fn fetch_cover(
        &self,
        url: &str,
        username: &str,
        track: &StoredTrack,
    ) -> Result<Option<(String, Cover)>, String> {
        let ver = cover_version(track);
        if let Some(cached) = self.cover_cache.lock().get(&ver).cloned() {
            return Ok(Some((ver, cached)));
        }

        let password = self.resolve_password(url, username);
        let client = self.build_client(url, username, &password)?;
        if let Some(ref cover_path) = track.cover_path {
            if let Ok(Some(img)) = read_cover_file(&client, cover_path).await {
                return Ok(Some((ver, img)));
            }
            let audio_version = track_version(track);
            if let Some(cached) = self.cover_cache.lock().get(&audio_version).cloned() {
                return Ok(Some((audio_version, cached)));
            }
        }
        if let Ok(parsed) = read_remote_audio_tags(&client, track, TagPurpose::Cover).await {
            if let Some(img) = parsed.cover {
                return Ok(Some((track_version(track), img)));
            }
        }
        Ok(None)
    }

    pub async fn get_track_lyrics(
        &self,
        list_id: &str,
        track_id: &str,
    ) -> Result<Option<String>, String> {
        let (client, track, cache_audio) = self.open_track(list_id, track_id)?;
        if let Some(ref lrc_path) = track.lyric_path {
            if let Ok(Some(text)) = read_lyric_file(&client, lrc_path).await {
                return Ok(Some(text));
            }
        }
        if cache_audio {
            if let Some(path) = self.cached_audio_path(&track_version(&track), track.size) {
                if let Ok(Ok(text)) = tokio::task::spawn_blocking(move || {
                    std::fs::File::open(path).map(crate::local_music::read_embedded_lyrics)
                })
                .await
                {
                    return Ok(text);
                }
            }
        }
        read_remote_audio_tags(&client, &track, TagPurpose::Lyrics)
            .await
            .map(|parsed| parsed.lyrics)
    }

    pub fn open_track(
        &self,
        list_id: &str,
        track_id: &str,
    ) -> Result<(WebDavClient, StoredTrack, bool), String> {
        let (url, username, track, cache_audio) = self.track_details(list_id, track_id)?;
        let password = self.resolve_password(&url, &username);
        let client = self.build_client(&url, &username, &password)?;
        Ok((client, track, cache_audio))
    }

    // Clone only the selected track. A list can contain thousands of tracks,
    // and its read lock must not span network requests or metadata parsing.
    fn track_details(
        &self,
        list_id: &str,
        track_id: &str,
    ) -> Result<(String, String, StoredTrack, bool), String> {
        let data = self.data.read();
        let list = data
            .lists
            .iter()
            .find(|l| l.id == list_id)
            .ok_or("未找到对应的 WebDAV 列表")?;
        let track = list
            .tracks
            .iter()
            .find(|t| t.id == track_id)
            .filter(|_| !list.hidden_ids.iter().any(|id| id == track_id))
            .ok_or("未找到 WebDAV 歌曲")?;
        Ok((
            list.url.clone(),
            list.username.clone(),
            track.clone(),
            data.preferences.cache_audio,
        ))
    }

    pub fn cached_audio_path(&self, version: &str, size: Option<u64>) -> Option<PathBuf> {
        self.cache.complete_audio(version, size)
    }

    pub(crate) fn prefetch(
        &self,
        list: &str,
        id: &str,
        lyrics: Option<super::playback::PrefixLyrics>,
    ) {
        let Ok((client, track, cache_audio)) = self.open_track(list, id) else {
            self.playback.discard();
            return;
        };
        let version = track_version(&track);
        if cache_audio && self.cached_audio_path(&version, track.size).is_some() {
            self.playback.discard();
            return;
        }
        self.playback.prefetch(
            format!("biu-webdav://audio/{list}/{id}"),
            version,
            client,
            track.path,
            track.size,
            lyrics.filter(|_| track.lyric_path.is_none()),
        );
    }

    fn backup_connection(&self, id: &str) -> Result<(WebDavClient, String), String> {
        let list = self.list_config(id)?;
        let password = self.resolve_password(&list.url, &list.username);
        let client = self.build_client(&list.url, &list.username, &password)?;
        let dir = format!(
            "{}BiuBiu-Backups/",
            resolve_webdav_directory(&client.base, &list.directory)
        );
        Ok((client, dir))
    }

    pub async fn list_backups(&self, id: &str) -> Result<Vec<String>, String> {
        let (client, dir) = self.backup_connection(id)?;
        match client.list(&dir).await {
            Ok(entries) => {
                let mut names: Vec<String> = entries
                    .into_iter()
                    .filter(|e| !e.collection && is_valid_backup_name(&e.filename))
                    .map(|e| e.filename)
                    .collect();
                names.sort();
                names.reverse();
                Ok(names)
            }
            Err(WebDavHttpError { status: 404, .. }) => Ok(Vec::new()),
            Err(e) => Err(e.message),
        }
    }

    pub async fn upload_backup(&self, id: &str, text: &str) -> Result<String, String> {
        if text.len() > MAX_BACKUP_BYTES {
            return Err("备份格式错误或超过 8 MiB".to_string());
        }
        let parsed: serde_json::Value =
            serde_json::from_str(text).map_err(|_| "备份格式错误或超过 8 MiB".to_string())?;
        let valid = parsed.get("format").and_then(|v| v.as_str()) == Some("biubiu-desktop")
            && parsed.get("version").and_then(|v| v.as_i64()) == Some(1);
        if !valid {
            return Err("备份格式错误或超过 8 MiB".to_string());
        }

        let (client, dir) = self.backup_connection(id)?;
        let mkcol = Method::from_bytes(b"MKCOL").unwrap();
        let mk_resp = client.request(&dir, mkcol, None, None, false).await?;
        let mk_status = mk_resp.status().as_u16();
        if mk_status != 405 && !mk_resp.status().is_success() {
            return Err(WebDavHttpError::new(mk_status).message);
        }

        let ts = chrono::Utc::now()
            .format("%Y-%m-%dT%H-%M-%S-%3fZ")
            .to_string();
        let short_id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let name = format!("biubiu-{ts}-{short_id}.json");

        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert("If-None-Match", HeaderValue::from_static("*"));
        let put_resp = client
            .request(
                &format!("{dir}{name}"),
                Method::PUT,
                Some(headers),
                Some(text.as_bytes().to_vec()),
                false,
            )
            .await?;
        if !put_resp.status().is_success() {
            return Err(WebDavHttpError::new(put_resp.status().as_u16()).message);
        }
        Ok(name)
    }

    pub async fn download_backup(&self, id: &str, name: &str) -> Result<String, String> {
        if !is_valid_backup_name(name) {
            return Err("无效的备份文件名".to_string());
        }
        let (client, dir) = self.backup_connection(id)?;
        let resp = client
            .request(&format!("{dir}{name}"), Method::GET, None, None, false)
            .await?;
        if !resp.status().is_success() {
            return Err(WebDavHttpError::new(resp.status().as_u16()).message);
        }
        let bytes = read_limited_bytes(resp, MAX_BACKUP_BYTES, false).await?;
        String::from_utf8(bytes).map_err(|_| "备份文件编码无效".to_string())
    }
}

/// Deleting a file can shift a pending tag reader's index during a request.
fn track_index(tracks: &[StoredTrack], hint: usize, id: &str) -> Option<usize> {
    if tracks.get(hint).is_some_and(|t| t.id == id) {
        Some(hint)
    } else {
        tracks.iter().position(|t| t.id == id)
    }
}

/// Build the ID index only after the scan. Move tags, including any that
/// arrived during the scan, out of rows that are about to be dropped.
fn reuse_tags(previous: &mut [StoredTrack], current: &mut [StoredTrack]) -> Vec<String> {
    let positions = {
        let by_id: HashMap<_, _> = current
            .iter()
            .enumerate()
            .map(|(i, t)| (t.id.as_str(), i))
            .collect();
        previous
            .iter()
            .map(|t| by_id.get(t.id.as_str()).copied())
            .collect::<Vec<_>>()
    };
    let mut removed = Vec::new();
    for (prev, position) in previous.iter_mut().zip(positions) {
        let Some(index) = position else {
            removed.push(std::mem::take(&mut prev.id));
            continue;
        };
        let track = &mut current[index];
        if !prev.metadata_parsed && prev.tags_version.is_none() {
            continue;
        }
        let same_file = prev.etag == track.etag
            && prev.size == track.size
            && prev.modified_at == track.modified_at;
        if same_file
            && (prev.metadata_parsed || prev.tags_version.as_deref() == Some(&track_version(track)))
        {
            track.title = std::mem::take(&mut prev.title);
            track.artist = prev.artist.take();
            track.album = prev.album.take();
            track.duration = prev.duration;
            track.year = prev.year;
            track.disc = prev.disc;
            track.track = prev.track;
            track.lossless = prev.lossless;
            track.has_cover = prev.has_cover || track.cover_path.is_some();
            track.tags_version = Some(
                prev.tags_version
                    .take()
                    .unwrap_or_else(|| track_version(track)),
            );
            track.metadata_parsed = true;
        }
    }
    removed
}

fn apply_parsed_tags(track: &mut StoredTrack, parsed: ParsedAudioTags, ver: String) {
    if let Some(title) = parsed.title {
        track.title = title;
    }
    if parsed.artist.is_some() {
        track.artist = parsed.artist;
    }
    if parsed.album.is_some() {
        track.album = parsed.album;
    }
    if parsed.duration.is_some() {
        track.duration = parsed.duration;
    }
    if parsed.year.is_some() {
        track.year = parsed.year;
    }
    if parsed.disc.is_some() {
        track.disc = parsed.disc;
    }
    if parsed.track.is_some() {
        track.track = parsed.track;
    }
    if parsed.lossless.is_some() {
        track.lossless = parsed.lossless;
    }
    if parsed.cover.is_some() {
        track.has_cover = true;
    }
    track.tags_version = Some(ver);
    track.metadata_parsed = true;
}

fn is_valid_backup_name(name: &str) -> bool {
    // biubiu-YYYY-MM-DDTHH-MM-SS-mmmZ-xxxxxxxx.json
    if !name.starts_with("biubiu-") || !name.ends_with(".json") {
        return false;
    }
    let inner = &name[7..name.len() - 5];
    let Some((ts, hex_part)) = inner.rsplit_once('-') else {
        return false;
    };
    hex_part.len() == 8
        && hex_part.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
        && ts.len() == 24
        && ts.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 | 13 | 16 | 19 => b == b'-',
            10 => b == b'T',
            23 => b == b'Z',
            _ => b.is_ascii_digit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn track(id: &str) -> StoredTrack {
        serde_json::from_value(json!({
            "id":id, "path":format!("/{id}.flac"), "title":id, "filename":format!("{id}.flac"),
            "folder":"/", "format":"flac", "size":123, "etag":"old",
        }))
        .unwrap()
    }

    #[test]
    fn refresh_moves_unchanged_tags_and_invalidates_replaced_files() {
        let mut original = ["gone", "a", "b", "removed"].map(track);
        for row in &mut original {
            row.title = "已解析的标题".to_owned();
            row.artist = Some("歌手".to_owned());
            row.metadata_parsed = true;
            row.tags_version = Some(track_version(row));
            row.has_cover = true;
        }
        let title_ptr = original[1].title.as_ptr();
        let mut current = ["b", "new", "a"].map(track);
        current[0].etag = Some("replaced".to_owned());
        assert_eq!(reuse_tags(&mut original, &mut current), ["gone", "removed"]);
        assert!(!current[0].metadata_parsed);
        assert_eq!(current[0].title, "b");
        assert!(!current[1].has_cover);
        assert_eq!(current[2].title.as_ptr(), title_ptr);
        assert!(current[2].has_cover);
        assert_eq!(current[2].artist.as_deref(), Some("歌手"));
        assert_eq!(track_index(&current, 1, "a"), Some(2));
        assert_eq!(track_index(&current, 3, "removed"), None);
    }

    #[tokio::test]
    async fn hiding_tracks_deduplicates_ids_and_survives_reopening_the_library() {
        let temp = tempfile::tempdir().unwrap();
        let storage = Arc::new(StorageManager::new(temp.path().to_owned()).unwrap());
        storage.write_json("webdav", &json!({
            "lists":[{"id":"test", "name":"测试", "url":"https://example.org/", "username":"u",
                      "directory":"/", "includeSubdirectories":true, "lazyMetadata":true,
                      "removeRemoteFiles":false, "hiddenIds":["hidden"],
                      "tracks":[track("a"), track("b"), track("hidden")]}]
        })).unwrap();
        let http = Arc::new(BiliHttpClient::new(temp.path().into(), Default::default()).unwrap());
        let manager = WebDavManager::new(storage.clone(), http.clone());
        let selected = ["b", "missing", "b"]
            .into_iter()
            .map(String::from)
            .collect();
        let result = manager
            .remove_tracks("test", selected, false)
            .await
            .unwrap();
        assert_eq!(result.removed, ["b"]);
        assert!(result.error.is_none());
        let reloaded = WebDavManager::new(storage, http);
        let view = reloaded.library_view(Some("test"));
        assert_eq!(view.lists[0].tracks.len(), 1);
        assert_eq!(view.lists[0].tracks[0].id, "a");
        let data = reloaded.data.read();
        assert_eq!(data.lists[0].hidden_ids, ["hidden", "b"]);
        assert_eq!(data.lists[0].tracks.len(), 3);
    }

    #[test]
    fn existing_webdav_snapshot_preserves_hidden_tracks_and_settings_on_flush() {
        let temp = tempfile::tempdir().unwrap();
        let storage = Arc::new(StorageManager::new(temp.path().to_owned()).unwrap());
        let raw = json!({
            "lists":[{"id":"test", "name":"测试", "url":"https://example.org/", "username":"u",
                      "directory":"/", "includeSubdirectories":true, "lazyMetadata":true,
                      "removeRemoteFiles":false, "hiddenIds":["hidden"], "tracks":[track("a"), track("hidden")]}],
            "passwords":{"ref":"fixture"}, "preferences":{"cacheAudio":true,"debugLog":false}
        });
        storage.write_json("webdav", &raw).unwrap();
        let http = Arc::new(BiliHttpClient::new(temp.path().into(), Default::default()).unwrap());
        let manager = WebDavManager::new(storage.clone(), http.clone());
        assert_eq!(manager.get_library().lists[0].tracks.len(), 1);
        manager.data.write().lists[0].tracks[0].title = "新标题".into();
        manager.tags_dirty.store(true, Ordering::Release);
        manager.flush_tags();
        assert!(!manager.tags_dirty.load(Ordering::Acquire));
        let reloaded = WebDavManager::new(storage, http);
        let data = reloaded.data.read();
        assert_eq!(data.lists[0].tracks[0].title, "新标题");
        assert_eq!(data.lists[0].hidden_ids, ["hidden"]);
        assert_eq!(data.lists[0].tracks.len(), 2);
        assert_eq!(data.passwords["ref"], "fixture");
        assert!(data.preferences.cache_audio);
    }
}
