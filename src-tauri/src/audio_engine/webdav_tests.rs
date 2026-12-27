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
        let db = Arc::new(StorageManager::new(root.path().into()).unwrap());
        db.write_json("webdav", &serde_json::json!({
            "preferences": {"cacheAudio":false},
            "lists":[{"id":"list", "name":"test", "url":url, "username":"", "directory":"",
                "includeSubdirectories":false, "lazyMetadata":true, "removeRemoteFiles":false,
                "tracks":[{"id":"id","title":"silent","filename":"test.wav","path":"/test.wav",
                    "folder":"","size":size,"format":"wav"}]}]
        })).unwrap();
        let http = Arc::new(BiliHttpClient::new(root.path().into(), Default::default()).unwrap());
        let dav = Arc::new(WebDavManager::new(db.clone(), http.clone()));
        let engine = AudioEngineHandle::new(http, dav, db, PathBuf::new());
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
