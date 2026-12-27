use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use lofty::config::{ParseOptions, ParsingMode};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::id3::v2::{Frame, Id3v2Tag, SynchronizedTextFrame, TimestampFormat};
use lofty::probe::Probe;
use lofty::tag::TagType;
use lofty::tag::{Accessor, ItemKey};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::webdav::metadata::{decode_text_bytes, MAX_LYRIC_LENGTH};

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "m4a", "aac", "ogg", "wma", "aiff"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMusicItem {
    pub id: String,
    pub path: String,
    pub dir: String,
    pub title: String,
    pub filename: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub modified_at: Option<u64>,
    pub size: u64,
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedLocalMusic {
    pub id: String,
    pub path: String,
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| AUDIO_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn canonical_path_for_id(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut s = canonical.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        s = stripped.to_string();
    }
    s.to_lowercase()
}

pub fn local_file_id(path: &Path) -> String {
    let canon = canonical_path_for_id(path);
    let mut hasher = Md5::new();
    hasher.update(canon.as_bytes());
    hex::encode(hasher.finalize())
}

fn list_dir_audio_files(dir: &str) -> std::io::Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_file() && is_audio_file(&path) {
            files.push(path);
        }
    }
    Ok(files)
}

pub fn scan_local_music(dirs: Vec<String>) -> Result<Vec<LocalMusicItem>, String> {
    let mut items = Vec::new();
    for dir in dirs {
        for file in list_dir_audio_files(&dir).map_err(|e| e.to_string())? {
            let Ok(meta) = std::fs::metadata(&file) else {
                continue;
            };
            let id = local_file_id(&file);
            let format = file
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let fallback_title = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();

            let mut title = fallback_title;
            let mut duration = None;
            let mut artist = None;
            let mut album = None;
            if let Some(probe) = Probe::open(&file)
                .ok()
                .and_then(|p| p.guess_file_type().ok())
            {
                if let Ok(tagged) = probe
                    .options(ParseOptions::new().read_cover_art(false))
                    .read()
                {
                    let secs = tagged.properties().duration().as_secs_f64();
                    if secs.is_finite() && secs > 0.0 {
                        duration = Some(secs);
                    }
                    if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                        artist = tag.artist().map(|s| s.into_owned());
                        album = tag.album().map(|s| s.into_owned());
                        if let Some(t) = tag.title() {
                            let trimmed = t.trim();
                            if !trimmed.is_empty() {
                                title = trimmed.to_string();
                            }
                        }
                    }
                }
            }

            let created_time = meta
                .created()
                .or_else(|_| meta.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);

            items.push(LocalMusicItem {
                id,
                path: file.to_string_lossy().to_string(),
                dir: dir.clone(),
                title,
                size: meta.len(),
                format,
                duration,
                filename: file
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                artist,
                album,
                created_at: created_time,
                modified_at: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|t| t.as_millis() as u64),
            });
        }
    }
    Ok(items)
}

pub fn resolve_local_music(ids: Vec<String>, dirs: Vec<String>) -> Vec<ResolvedLocalMusic> {
    let mut wanted: HashSet<String> = ids
        .into_iter()
        .filter(|id| id.len() == 32 && id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')))
        .collect();
    let mut out = Vec::new();
    if wanted.is_empty() {
        return out;
    }
    for dir in dirs {
        for file in list_dir_audio_files(&dir).unwrap_or_default() {
            let id = local_file_id(&file);
            if wanted.remove(&id) {
                out.push(ResolvedLocalMusic {
                    id,
                    path: file.to_string_lossy().to_string(),
                });
            }
            if wanted.is_empty() {
                return out;
            }
        }
    }
    out
}

pub fn delete_local_music_file(file_path: &str, roots: &[String]) -> bool {
    let p = Path::new(file_path);
    if !p.is_file()
        || !is_audio_file(p)
        || !p
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
            .is_some_and(|parent| {
                roots
                    .iter()
                    .any(|root| Path::new(root).canonicalize().ok().as_ref() == Some(&parent))
            })
    {
        return false;
    }
    std::fs::remove_file(p).is_ok()
}

pub fn file_url_to_path_candidates(audio_url: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if !audio_url.starts_with("file://") {
        return out;
    }
    if let Ok(parsed) = Url::parse(audio_url) {
        if let Ok(p) = parsed.to_file_path() {
            out.push(p);
        }
    }
    let mut legacy = audio_url.strip_prefix("file://").unwrap_or("").to_string();
    if cfg!(target_os = "windows")
        && legacy.starts_with('/')
        && legacy.len() > 2
        && legacy.as_bytes()[2] == b':'
    {
        legacy = legacy[1..].to_string();
    }
    let legacy_path = PathBuf::from(legacy);
    if !out.contains(&legacy_path) {
        out.push(legacy_path);
    }
    out
}

pub(crate) fn read_sidecar(file: File) -> Option<String> {
    let mut bytes = Vec::new();
    file.take(MAX_LYRIC_LENGTH as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_LYRIC_LENGTH {
        return None;
    }
    let text = decode_text_bytes(&bytes);
    (!text.is_empty()).then_some(text)
}

fn synchronized_lyrics(bytes: &[u8]) -> Option<String> {
    if bytes.first() == Some(&1) && !matches!(bytes.get(6..8), Some([0xff, 0xfe] | [0xfe, 0xff])) {
        return None;
    }
    if bytes.len() > MAX_LYRIC_LENGTH {
        return None;
    }
    let frame = SynchronizedTextFrame::parse(bytes, Default::default()).ok()?;
    let mut text = String::new();
    for (ms, part) in frame.content {
        if part.trim().is_empty() {
            continue;
        }
        if frame.timestamp_format == TimestampFormat::MS {
            use std::fmt::Write;
            let _ = write!(
                text,
                "[{:02}:{:02}.{:03}]",
                ms / 60000,
                ms / 1000 % 60,
                ms % 1000
            );
        }
        text.push_str(part.trim());
        text.push('\n');
        if text.len() >= MAX_LYRIC_LENGTH {
            break;
        }
    }
    (!text.is_empty()).then(|| text.trim_end().chars().take(MAX_LYRIC_LENGTH).collect())
}

fn lyric_value(item: &lofty::tag::TagItem) -> Option<String> {
    let value = item.value();
    let raw = match item.key() {
        ItemKey::Lyrics => value.text()?,
        ItemKey::Unknown(key)
            if matches!(
                key.to_ascii_uppercase()
                    .replace([' ', '_', '-'], "")
                    .as_str(),
                "LYRIC"
                    | "LYRICS"
                    | "UNSYNCEDLYRICS"
                    | "UNSYNCHRONIZEDLYRICS"
                    | "SYNCEDLYRICS"
                    | "SYNCHRONIZEDLYRICS"
                    | "USLT"
                    | "LRC"
                    | "WM/LYRICS"
            ) =>
        {
            value.text()?
        }
        // Some tag editors write LRC to COMMENT. Never show ordinary comments as lyrics.
        ItemKey::Comment if value.text()?.contains("[00:") => value.text()?,
        _ => return None,
    };
    let text = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}' || c == '\0');
    (!text.is_empty()).then(|| text.chars().take(MAX_LYRIC_LENGTH).collect())
}

pub(crate) fn read_embedded_lyrics(file: File) -> Option<String> {
    let options = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(false)
        .parsing_mode(ParsingMode::Relaxed);
    let tagged = Probe::new(std::io::BufReader::new(file))
        .options(options)
        .guess_file_type()
        .ok()?
        .read()
        .ok()?;
    lyrics_from_tags(tagged)
}

pub(crate) fn lyrics_from_tags(mut tagged: lofty::file::TaggedFile) -> Option<String> {
    let mut plain = None;
    for item in tagged.tags().iter().flat_map(|tag| tag.items()) {
        if let Some(text) = lyric_value(item) {
            if text.lines().any(|line| {
                line.trim_start().starts_with('[') && line.contains(':') && line.contains(']')
            }) {
                return Some(text);
            }
            plain.get_or_insert(text);
        }
    }
    // Lofty keeps SYLT in the format-specific ID3 companion, outside generic TagItems.
    if let Some(tag) = tagged
        .remove(TagType::Id3v2)
        .filter(|t| t.has_format_specific_items())
    {
        let id3 = Id3v2Tag::from(tag);
        for frame in &id3 {
            if let Frame::Binary(binary) = frame {
                if frame.id().as_str() == "SYLT" {
                    if let Some(text) = synchronized_lyrics(&binary.data) {
                        return Some(text);
                    }
                }
            }
        }
    }
    plain
}

pub fn read_local_lyrics(
    audio_url: &str,
    allowed_roots: &[String],
    embedded: Option<String>,
) -> Option<String> {
    let canon_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .collect();

    for candidate in file_url_to_path_candidates(audio_url) {
        if !candidate.is_absolute() || !is_audio_file(&candidate) {
            continue;
        }
        let Ok(audio_canon) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if !audio_canon.is_file() {
            continue;
        }
        let Some(parent) = audio_canon.parent() else {
            continue;
        };
        if !canon_roots.iter().any(|r| r == parent) {
            continue;
        }

        // Check sidecar .spl then .lrc in the same directory
        for ext in ["spl", "lrc"] {
            let sidecar = audio_canon.with_extension(ext);
            if let Ok(sc_canon) = std::fs::canonicalize(&sidecar) {
                if sc_canon.parent() == Some(parent) && sc_canon.is_file() {
                    if let Some(text) = File::open(sc_canon).ok().and_then(read_sidecar) {
                        return Some(text);
                    }
                }
            }
        }

        return embedded.or_else(|| File::open(audio_canon).ok().and_then(read_embedded_lyrics));
    }
    None
}
