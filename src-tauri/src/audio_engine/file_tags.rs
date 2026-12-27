//! Metadata belongs to the decoder that actually started, including native queue changes.
use super::*;
use crate::webdav::metadata::Cover;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileTags {
    pub id: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration: Option<f64>,
    pub cover: Option<String>,
    pub lossless: Option<bool>,
    pub web_dav_list_id: Option<String>,
    #[serde(skip)]
    pub generation: u64,
    // Bytes clones share the compressed image. Never serialize it into a queue or event.
    #[serde(skip)]
    local_cover: Option<Cover>,
    #[serde(skip)]
    pub thumbnail: axum::body::Bytes,
    // Desktop media controls need an ordinary URL, but must never receive
    // the media server token that grants access to the rest of the library.
    #[cfg(desktop)]
    #[serde(skip)]
    pub artwork_key: Option<uuid::Uuid>,
}

impl AudioEngineHandle {
    #[cfg(desktop)]
    pub(crate) fn system_artwork(&self, key: &str) -> Option<axum::body::Bytes> {
        let key = uuid::Uuid::parse_str(key).ok()?;
        self.file_tags
            .read()
            .as_ref()
            .filter(|tags| tags.artwork_key == Some(key))
            .map(|tags| tags.thumbnail.clone())
    }

    pub(crate) fn local_playback_cover(&self, id: &str, edge: Option<u32>) -> Option<Cover> {
        let current = self.file_tags.read();
        let tags = current
            .as_ref()
            .filter(|tags| tags.id == id && tags.web_dav_list_id.is_none())?;
        if edge.is_some_and(|edge| edge <= 256) && !tags.thumbnail.is_empty() {
            return Some(("image/jpeg".into(), tags.thumbnail.clone()));
        }
        tags.local_cover.clone()
    }

    pub(super) fn load_file_tags(
        self: &Arc<Self>,
        generation: u64,
        prefix: Option<oneshot::Receiver<Arc<Vec<u8>>>>,
        cancel: CancellationToken,
    ) {
        let src = self.current_src.read().clone();
        if prefix.is_none() && !src.starts_with("file://") && !src.starts_with("content://") {
            return;
        }
        let engine = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {}
                _ = engine.read_file_tags(generation, src, prefix) => {}
            }
        });
    }

    async fn read_file_tags(
        &self,
        generation: u64,
        src: String,
        prefix: Option<oneshot::Receiver<Arc<Vec<u8>>>>,
    ) {
        // The first play command can beat the WebView's initial queue sync.
        let matches = |track: &NativeQueueTrack| match track.source.as_deref() {
            Some("webdav") => track
                .web_dav_list_id
                .as_ref()
                .is_some_and(|list| src == format!("biu-webdav://audio/{list}/{}", track.id)),
            Some("local") => track.audio_url.as_ref() == Some(&src),
            _ => false,
        };
        let track = loop {
            let changed = self.queue_changed.notified();
            if let Some(track) = self.current_track().filter(matches) {
                break track;
            }
            // The surrounding select cancels this wait when the decoder is replaced.
            changed.await;
        };
        let id = track.id;
        let mut tags = FileTags {
            id: id.clone(),
            generation,
            ..Default::default()
        };
        let lyrics;
        if let Some(prefix) = prefix {
            let Some(list) = track.web_dav_list_id else {
                return;
            };
            let Ok((remote, embedded)) = self
                .webdav
                .playback_tags(&list, &id, prefix, self.core.duration_secs())
                .await
            else {
                return;
            };
            tags.duration = remote.duration;
            tags.title = Some(remote.title);
            tags.artist = remote.artist;
            tags.album = remote.album;
            tags.lossless = remote.lossless;
            if remote.has_cover {
                tags.cover = Some(format!("biu-webdav://cover/{list}/{id}"));
                if let Ok(Some((mime, bytes))) =
                    self.webdav.get_track_cover(&list, &id, Some(256)).await
                {
                    if mime == "image/jpeg" && bytes.len() <= 256 * 1024 {
                        tags.thumbnail = bytes;
                    }
                }
            }
            tags.web_dav_list_id = Some(list);
            lyrics = embedded;
        } else {
            let Some((local, thumbnail)) =
                crate::artwork::local_playback_tags(self.storage.clone(), src.clone()).await
            else {
                return;
            };
            tags.title = local.title;
            tags.artist = local.artist;
            tags.album = local.album;
            if let Some(image) = local.cover {
                tags.cover = Some(format!("biu-local://cover/{id}"));
                tags.thumbnail = thumbnail;
                tags.local_cover = Some(image);
            }
            lyrics = local.lyrics;
        }
        #[cfg(desktop)]
        if !tags.thumbnail.is_empty() {
            tags.artwork_key = Some(uuid::Uuid::new_v4());
        }
        {
            // Only commit while the decoder and cursor still identify this exact file.
            let _active = self.core.active.lock();
            if self.core.generation.load(Ordering::SeqCst) != generation
                || self.queue.read().play_id.as_ref() != Some(&id)
            {
                return;
            }
            *self.file_tags.write() = Some(tags.clone());
            self.update_metadata(NativeTrackMetadata {
                play_id: Some(id.clone()),
                title: tags.title.clone().or(Some(track.title)),
                artist: tags.artist.clone().or(track.owner_name),
                cover: tags.cover.clone(),
                duration: tags.duration.or(track.duration),
            });
        }
        self.emit_state();
        if let Some(app) = self.app_handle.read().as_ref() {
            let _ = app.emit_to("main", "audio://file-tags", &tags);
        }

        if let Some(text) = lyrics {
            let source = match tags.web_dav_list_id {
                Some(list) => crate::lyrics::LyricSource::WebDav(list),
                None => crate::lyrics::LyricSource::Local(src),
            };
            self.lyrics
                .seed_embedded(&id, source, text, &self.storage)
                .await;
        }
    }
}
