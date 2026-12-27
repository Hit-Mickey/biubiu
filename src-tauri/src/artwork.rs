use std::fs::File;
use std::io::{BufReader, Cursor};
use std::sync::Arc;

use image::{codecs::jpeg::JpegEncoder, ImageReader, Limits};
use lofty::config::{ParseOptions, ParsingMode};
use lofty::file::{TaggedFile, TaggedFileExt};
use lofty::picture::{Picture, PictureType};
use lofty::probe::Probe;
use tokio::sync::Semaphore;

use crate::storage::StorageManager;

// A large embedded cover can occupy tens of MiB when decoded. Share one decoder
// between background tag scans and requests from all visible lists.
static DECODER: Semaphore = Semaphore::const_new(1);

pub(crate) fn front_cover(file: &TaggedFile) -> Option<&Picture> {
    file.tags()
        .iter()
        .flat_map(|tag| tag.pictures())
        .filter(|p| !p.data().is_empty() && p.data().len() <= 8 * 1024 * 1024)
        .min_by_key(|p| p.pic_type() != PictureType::CoverFront)
}

fn thumbnail(bytes: &[u8], edge: u32) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(48 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?.thumbnail(edge, edge).into_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 84)
        .encode(
            &image,
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    Some(jpeg)
}

async fn decode<T: Send + 'static>(work: impl FnOnce() -> Option<T> + Send + 'static) -> Option<T> {
    let permit = DECODER.acquire().await.ok()?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .ok()?
}

pub(crate) async fn remote_thumbnail(
    storage: Arc<StorageManager>,
    version: String,
    bytes: axum::body::Bytes,
    edge: u32,
) -> Option<Vec<u8>> {
    decode(move || {
        let jpeg = thumbnail(&bytes, edge)?;
        storage.cache_thumbnail(&version, &jpeg);
        Some(jpeg)
    })
    .await
}

fn embedded_thumbnail(file: File) -> Option<Vec<u8>> {
    let tagged = Probe::new(BufReader::new(file))
        .options(
            ParseOptions::new()
                .read_properties(false)
                .parsing_mode(ParsingMode::Relaxed),
        )
        .guess_file_type()
        .ok()?
        .read()
        .ok()?;
    // Only cache absence after a successful tag read, never after an I/O error.
    match front_cover(&tagged) {
        Some(picture) => thumbnail(picture.data(), 128),
        None => Some(Vec::new()),
    }
}

// Use the same source as mpv. A restored playlist may start before the
// library index is populated. Only keep the current track's preview in RAM.
pub(crate) async fn local_playback_tags(
    _storage: Arc<StorageManager>,
    src: String,
) -> Option<(crate::webdav::metadata::ParsedAudioTags, axum::body::Bytes)> {
    decode(move || {
        #[cfg(target_os = "android")]
        let file = crate::android::open_document(&src).ok()?;
        #[cfg(desktop)]
        let file = {
            let dirs = _storage.get_local_music_dirs();
            crate::local_music::file_url_to_path_candidates(&src)
                .into_iter()
                .find_map(|path| {
                    let path = path.to_str()?;
                    dirs.iter().find_map(|dir| local_file(dir, path))
                })?
        };
        let tags = crate::webdav::metadata::playback_file(file)?;
        let jpeg = tags
            .cover
            .as_ref()
            .and_then(|(_, bytes)| thumbnail(bytes, 256));
        Some((tags, jpeg.unwrap_or_default().into()))
    })
    .await
}

fn local_file(_dir: &str, path: &str) -> Option<File> {
    #[cfg(desktop)]
    let file = {
        let path = std::fs::canonicalize(path).ok()?;
        if path.parent()? != std::fs::canonicalize(_dir).ok()? {
            return None;
        }
        File::open(path).ok()?
    };
    #[cfg(target_os = "android")]
    let file = crate::android::open_document(path).ok()?;
    Some(file)
}

pub(crate) async fn local_thumbnail(storage: Arc<StorageManager>, id: String) -> Option<Vec<u8>> {
    decode(move || {
        let (dir, path, version) = storage.local_cover_file(&id)?;
        if !storage.get_local_music_dirs().contains(&dir) {
            return None;
        }
        if let Some(jpeg) = storage.thumbnail(&version) {
            return Some(jpeg);
        }
        let jpeg = embedded_thumbnail(local_file(&dir, &path)?)?;
        storage.cache_thumbnail(&version, &jpeg);
        Some(jpeg)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flac_picture_without_text_tags_uses_front_cover_before_back() {
        let front = include_bytes!("../icons/128x128.png");
        let back = include_bytes!("../icons/32x32.png");
        let mut bytes = b"fLaC\x00\x00\x00\x22".to_vec();
        bytes.extend([0; 34]);
        for (kind, width, data) in [(4u32, 32u32, &back[..]), (3, 128, &front[..])] {
            let mut block = kind.to_be_bytes().to_vec();
            block.extend(9u32.to_be_bytes());
            block.extend(b"image/png");
            for value in [0, width, width, 32, 0, data.len() as u32] {
                block.extend(value.to_be_bytes());
            }
            block.extend(data);
            bytes.push(if kind == 3 { 0x86 } else { 6 });
            bytes.extend(&(block.len() as u32).to_be_bytes()[1..]);
            bytes.extend(block);
        }
        let mut file = tempfile::tempfile().unwrap();
        use std::io::{Seek, Write};
        file.write_all(&bytes).unwrap();
        file.rewind().unwrap();
        let thumbnail = embedded_thumbnail(file).expect("local FLAC picture");
        assert_eq!(thumbnail, super::thumbnail(front, 128).unwrap());
        use crate::webdav::metadata::{parse_tags_from_bytes, TagPurpose};
        let (parsed, ok) = parse_tags_from_bytes(&bytes, "flac", TagPurpose::Metadata);
        assert!(ok);
        let cover = parsed.cover.unwrap();
        assert_eq!(cover.1.as_ref(), front);
        assert_eq!(cover.1.as_ptr(), cover.clone().1.as_ptr());
        let (lyrics, ok) = parse_tags_from_bytes(&bytes, "flac", TagPurpose::Lyrics);
        assert!(ok);
        assert!(lyrics.cover.is_none());
    }
}
