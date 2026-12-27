use super::*;
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{stream, StreamExt};
use std::sync::mpsc;
use tokio::sync::Notify;

fn webdav_engine(root: &std::path::Path, url: &str, size: usize) -> Arc<AudioEngineHandle> {
    let db = Arc::new(StorageManager::new(root.into()).unwrap());
    db.write_json(
        "webdav",
        &serde_json::json!({
            "preferences": {"cacheAudio":false},
            "lists":[{"id":"list", "name":"test", "url":url, "username":"", "directory":"",
                "includeSubdirectories":false, "lazyMetadata":true, "removeRemoteFiles":false,
                "tracks":[{"id":"id","title":"silent","filename":"test.wav","path":"/test.wav",
                    "folder":"","size":size,"format":"wav"}]}]
        }),
    )
    .unwrap();
    let http = Arc::new(BiliHttpClient::new(root.into(), Default::default()).unwrap());
    let dav = Arc::new(WebDavManager::new(db.clone(), http.clone()));
    AudioEngineHandle::new(http, dav, db)
}

#[test]
fn pause_and_stale_eof_cannot_advance_the_background_queue() {
    let root = tempfile::tempdir().unwrap();
    let engine = webdav_engine(root.path(), "http://127.0.0.1/", 1);
    engine.sync_queue(
        serde_json::from_value(serde_json::json!({
            "list":[{"id":"a","title":"A","type":"audio"},{"id":"b","title":"B","type":"audio"}],
            "playId":"a","playMode":PLAY_MODE_LOOP,"shouldKeepPagesOrderInRandomPlayMode":true
        }))
        .unwrap(),
    );
    let gen = engine.core.generation.load(Ordering::SeqCst);
    *engine.core.active.lock() = true;
    engine.core.is_playing.store(true, Ordering::SeqCst);
    engine.on_track_ended(gen.wrapping_sub(1));
    assert!(engine.get_state().is_playing);
    engine.pause();
    engine.on_track_ended(gen);
    let state = engine.get_state();
    assert_eq!(state.play_id.as_deref(), Some("a"));
    assert!(!state.is_playing && !state.is_loading);
}

// Keep the next track's prefetch in flight across EOF, like a slow remote
// server. Android needs an active media session until decoding resumes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Requires libmpv. Uses local silence and a loopback WebDAV fixture."]
async fn mpv_background_handoff_keeps_prefetch_and_playback_until_queue_end() {
    let wav = Bytes::from(mpv::silent_wav(48_000, 2));
    let size = wav.len();
    let allow = Arc::new(Notify::new());
    let release = allow.clone();
    let (requests, seen) = mpsc::channel();
    let router = Router::new().route(
        "/test.wav",
        get(move |headers: HeaderMap| {
            let data = wav.clone();
            let release = release.clone();
            requests.send(headers["range"].clone()).unwrap();
            async move {
                release.notified().await;
                (
                    StatusCode::PARTIAL_CONTENT,
                    [("content-range", format!("bytes 0-{}/{size}", size - 1))],
                    data,
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    tokio::task::spawn_blocking(move || {
        let root = tempfile::tempdir().unwrap();
        let engine = webdav_engine(root.path(), &url, size);
        let path = root.path().join("local.wav");
        std::fs::write(&path, mpv::silent_wav(48_000, 3)).unwrap();
        engine.sync_queue(serde_json::from_value(serde_json::json!({
            "list":[
                {"id":"first","title":"local","type":"audio","source":"local","audioUrl":path},
                {"id":"id","title":"remote","type":"audio","source":"webdav","webDavListId":"list"}
            ],
            "playId":"first","playMode":PLAY_MODE_SEQUENCE,"shouldKeepPagesOrderInRandomPlayMode":true
        })).unwrap());
        let (tx, rx) = mpsc::channel();
        *engine.smtc_tx.lock() = Some(tx);
        engine.play(PlayRequest {
            request:engine.reserve_play(), src:path.to_string_lossy().into_owned(),
            start_secs:0., volume:0.5, muted:true, rate:1., looping:false
        }).unwrap();
        engine.prepare_next();
        assert_eq!(seen.recv_timeout(Duration::from_secs(3)).unwrap(), "bytes=0-524287");
        let wait_for = |predicate: fn(&NativeAudioStateSnapshot) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                let state = engine.get_state();
                if predicate(&state) { break; }
                assert!(Instant::now() < deadline, "unexpected playback state: {state:?}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        wait_for(|s| s.src == "biu-webdav://audio/list/id");
        let loading = engine.get_state();
        assert!(loading.is_loading && !loading.is_playing);
        assert_eq!(loading.play_id.as_deref(), Some("id"));
        assert!(!rx.try_iter().any(|event| matches!(event, SmtcUpdate::Stopped)));
        allow.notify_one();
        wait_for(|s| s.is_playing && s.current_time > 0.);
        assert!(seen.try_recv().is_err(), "prefetch was discarded during handoff");
        wait_for(|s| !s.is_loading && !s.is_playing && s.current_time == 0.);
        assert_eq!(engine.get_state().play_id.as_deref(), Some("id"));
    }).await.unwrap();
    server.abort();
}

// Feed the real mpv demuxer five seconds of silence, then hold the socket
// open without data. Only release the Range response after the clock freezes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Requires libmpv. Uses a loopback WebDAV fixture and null audio output."]
async fn mpv_webdav_stall_updates_system_clock_and_respects_pause() {
    const CUT: usize = 44 + 5 * 96_000;
    let wav = Bytes::from(mpv::silent_wav(48_000, 20));
    let size = wav.len();
    let allow_resume = Arc::new(Notify::new());
    let release = allow_resume.clone();
    let router = Router::new().route(
        "/test.wav",
        get(move |headers: HeaderMap| {
            let data = wav.clone();
            let release = release.clone();
            async move {
                let start: usize = headers["range"]
                    .to_str()
                    .unwrap()
                    .trim_start_matches("bytes=")
                    .trim_end_matches('-')
                    .parse()
                    .unwrap();
                let range = format!("bytes {start}-{}/{size}", size - 1);
                let body = if start == 0 {
                    let head = stream::iter([Ok::<_, std::io::Error>(data.slice(..CUT))]);
                    Body::from_stream(head.chain(stream::pending()))
                } else {
                    if start == CUT {
                        release.notified().await;
                    }
                    Body::from(data.slice(start..))
                };
                (
                    StatusCode::PARTIAL_CONTENT,
                    [("content-range", range)],
                    body,
                )
                    .into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    tokio::task::spawn_blocking(move || {
        let root = tempfile::tempdir().unwrap();
        let engine = webdav_engine(root.path(), &url, size);
        for manual_pause in [false, true] {
            let (tx, rx) = mpsc::channel();
            *engine.smtc_tx.lock() = Some(tx);
            let initial = engine.play(PlayRequest {
                request: engine.reserve_play(), src:"biu-webdav://audio/list/id".into(),
                start_secs:0., volume:0.5, muted:true, rate:1., looping:false,
            }).unwrap();
            let deadline = Instant::now() + Duration::from_secs(9);
            let frozen = loop {
                let update = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
                if let SmtcUpdate::Playback { is_playing:false, position_secs } = update {
                    if position_secs > 0.5 { break position_secs; }
                }
            };
            assert!(engine.get_state().is_playing);
            assert_eq!(engine.get_state().timeline, initial.timeline);
            if manual_pause {
                engine.pause();
                allow_resume.notify_one();
                std::thread::sleep(Duration::from_millis(950));
                assert!(!engine.get_state().is_playing);
                assert!((engine.get_state().current_time - frozen).abs() < 0.2);
            } else {
                allow_resume.notify_one();
                let resumed = rx.recv_timeout(Duration::from_secs(5)).unwrap();
                assert!(matches!(resumed, SmtcUpdate::Playback { is_playing:true, position_secs } if position_secs > frozen));
                assert_eq!(engine.get_state().timeline, initial.timeline);
                assert!(engine.get_state().is_playing);
            }
            engine.stop();
        }
    }).await.unwrap();
    server.abort();
}
