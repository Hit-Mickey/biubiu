//! Drive the overlay from acknowledged MediaSession changes, even with a suspended WebView.
use std::sync::{Arc, OnceLock};

use serde_json::{json, Value};
use tauri::Manager;
use tokio::sync::watch;

use crate::{lyrics::LyricSource, state::AppState};

#[derive(Clone, Default)]
struct Request {
    id: Option<String>,
    hide_translation: Option<bool>, // None when the overlay is disabled.
}

static REQUEST: OnceLock<watch::Sender<Request>> = OnceLock::new();

fn state() -> Option<Arc<AppState>> {
    super::APP
        .get()?
        .try_state::<Arc<AppState>>()
        .map(|s| s.inner().clone())
}

fn channel() -> &'static watch::Sender<Request> {
    REQUEST.get_or_init(|| {
        let (tx, mut rx) = watch::channel(Request::default());
        tauri::async_runtime::spawn(async move {
            // Only one reader. Newer requests drop stale network reads, never the audio.
            while rx.changed().await.is_ok() {
                let request = rx.borrow_and_update().clone();
                if let (Some(id), Some(hide)) = (request.id, request.hide_translation) {
                    tokio::select! {
                        biased;
                        _ = rx.changed() => rx.mark_changed(),
                        result = publish_with_retry(&id, hide) => {
                            if let Err(error) = result {
                                eprintln!("[android] status lyrics: {error}");
                            }
                        }
                    }
                }
            }
        });
        tx
    })
}

pub fn enabled() -> bool {
    REQUEST
        .get()
        .is_some_and(|tx| tx.borrow().hide_translation.is_some())
}

pub fn configure(hide: Option<bool>) {
    channel().send_if_modified(|r| {
        let changed = r.hide_translation != hide;
        r.hide_translation = hide;
        changed
    });
    if hide.is_none() {
        if let Some(state) = state() {
            state.audio.lyrics.discard_next();
        }
    }
}

pub fn playing(id: Option<String>) {
    channel().send_if_modified(|r| {
        if r.id == id {
            return false;
        }
        r.id = id;
        r.hide_translation.is_some()
    });
}

pub fn updated(key: &str) {
    if let Some(tx) = REQUEST.get() {
        tx.send_if_modified(|r| {
            r.hide_translation.is_some()
                && r.id.as_deref().is_some_and(|id| {
                    key.strip_prefix("local-")
                        .or_else(|| key.strip_prefix("webdav-"))
                        == Some(id)
                })
        });
    }
}

// The first MediaSession update can arrive before queue hydration or while
// reconnecting to a provider. Only retry failures, never poll a track without lyrics.
async fn publish_with_retry(id: &str, hide: bool) -> Result<(), String> {
    for delay in [350, 1200] {
        if publish(id, hide).await.is_ok() {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
    }
    publish(id, hide).await
}

async fn publish(id: &str, hide: bool) -> Result<(), String> {
    let state = state().ok_or("播放器尚未就绪")?;
    let Some(track) = state.audio.current_track().filter(|t| t.id == id) else {
        return Err("正在同步播放队列".into());
    };
    let Some(source) = LyricSource::from_track(&track) else {
        return Ok(());
    };
    let key = format!("{}-{id}", track.source.as_deref().unwrap_or_default());
    let storage = state.storage.clone();
    let preferences = tokio::task::spawn_blocking(move || storage.get_track_lyrics(&key))
        .await
        .map_err(|e| e.to_string())??
        .unwrap_or_default();
    let saved = preferences
        .get("edited")
        .filter(|v| v.is_object())
        .unwrap_or(&preferences);
    let text = |field: &str| {
        saved
            .get(field)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
    };
    let primary = text("lyrics")
        .or_else(|| text("tLyrics"))
        .or_else(|| text("romaLyrics"));
    let original = if let Some(s) = primary {
        Value::String(s.to_owned())
    } else {
        // Check again after the database read: a skip may have replaced the cache slot.
        if !state.audio.is_current_track(id) {
            return Ok(());
        }
        state
            .audio
            .lyrics
            .read(
                id,
                source.clone(),
                source.load(id, &state.storage, &state.webdav),
            )
            .await?
            .1
            .unwrap_or_default()
    };
    if !state.audio.is_current_track(id) {
        return Ok(());
    }
    let translation = text("tLyrics")
        .filter(|s| !hide && Some(*s) != primary)
        .unwrap_or_default();
    let mut args = json!({
        "id": id, "hideTranslation": hide, "translation": translation,
        "offset": preferences["offset"].as_f64().unwrap_or(0.0) as i64,
    });
    args["lyrics"] = original;
    super::call("nativeStatusLyrics", args).await
}
