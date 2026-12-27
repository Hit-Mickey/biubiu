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
fn system_seeks_keep_the_paused_session_until_stop() {
    use souvlaki::{MediaControlEvent as Event, MediaPosition, SeekDirection::*};
    let root = tempfile::tempdir().unwrap();
    let engine = webdav_engine(root.path(), "http://127.0.0.1/", 1);
    let (tx, rx) = mpsc::channel();
    *engine.smtc_tx.lock() = Some(tx);
    *engine.current_src.write() = "file:///test.flac".into();
    engine.core.duration_ms.store(90_000, Ordering::SeqCst);
    engine.handle_media_event(Event::Pause);
    let paused_at = |expected: f64| {
        assert!(matches!(rx.try_recv().unwrap(),
            SmtcUpdate::Playback { is_playing: false, position_secs }
                if position_secs == expected));
    };
    paused_at(0.0);
    engine.handle_media_event(Event::SetPosition(MediaPosition(Duration::from_millis(
        45_250,
    ))));
    paused_at(45.25);
    engine.handle_media_event(Event::SeekBy(Backward, Duration::from_millis(2_500)));
    paused_at(42.75);
    engine.handle_media_event(Event::Seek(Forward));
    paused_at(52.75);
    engine.handle_media_event(Event::SeekBy(Forward, Duration::from_secs(50)));
    paused_at(90.0);
    engine.handle_media_event(Event::SeekBy(Backward, Duration::from_secs(100)));
    paused_at(0.0);
    engine.seek_source(8.0, Some("file:///stale.flac"));
    engine.seek(f64::NAN);
    assert!(rx.try_recv().is_err());
    engine.stop();
    assert!(matches!(rx.try_recv(), Ok(SmtcUpdate::Stopped)));
    engine.handle_media_event(Event::Seek(Forward));
    assert!(rx.try_recv().is_err());
    assert_eq!(engine.core.seek_target_ms.load(Ordering::SeqCst), u64::MAX);
}

fn tagged_flac() -> Vec<u8> {
    let mut data = b"fLaC\x00\x00\x00\x22".to_vec();
    data.extend([0; 34]);
    let comments = [
        "LYRICS=[00:00.00]Sample",
        "TITLE=Embedded",
        "ARTIST=Artist",
        "ALBUM=Album",
    ];
    let mut block = 0u32.to_le_bytes().to_vec();
    block.extend((comments.len() as u32).to_le_bytes());
    for comment in comments {
        block.extend((comment.len() as u32).to_le_bytes());
        block.extend(comment.as_bytes());
    }
    data.extend([4, 0, 0, block.len() as u8]);
    data.extend(block);
    let png = include_bytes!("../../icons/32x32.png");
    let mut image = 3u32.to_be_bytes().to_vec();
    image.extend(9u32.to_be_bytes());
    image.extend(b"image/png");
    for field in [0, 32, 32, 32, 0, png.len() as u32] {
        image.extend(field.to_be_bytes());
    }
    image.extend(png);
    data.push(0x86);
    data.extend(&(image.len() as u32).to_be_bytes()[1..]);
    data.extend(image);
    data
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn automatic_handoff_reuses_webdav_audio_prefix_for_lyrics_and_artwork() {
    let data = Bytes::from(tagged_flac());
    let size = data.len();
    let (requests, seen) = mpsc::channel();
    let router = Router::new().route(
        "/test.wav",
        get(move |headers: HeaderMap| {
            requests.send(headers["range"].clone()).unwrap();
            let data = data.clone();
            async move {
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
    let root = tempfile::tempdir().unwrap();
    let engine = webdav_engine(root.path(), &url, size);
    let track: NativeQueueTrack = serde_json::from_value(serde_json::json!({
        "id":"id","title":"remote","type":"audio","source":"webdav","webDavListId":"list"
    }))
    .unwrap();
    let tx = engine.prepare_lyrics(Some(&track));
    engine.prepare_track(Some(track), tx);
    engine.lyrics.retain_track(Some("id"));
    let (_, lyrics) = engine
        .lyrics
        .read(
            "id",
            crate::lyrics::LyricSource::WebDav("list".into()),
            async { panic!("the player must reuse the native result") },
        )
        .await
        .unwrap();
    assert_eq!(lyrics, Some(serde_json::json!("[00:00.00]Sample")));
    let src = "biu-webdav://audio/list/id";
    let mut lease = engine.webdav.playback.claim(src);
    let prefix = lease.tag_prefix();
    let _input = open_media_source(&engine, src, &mut lease).unwrap();
    let (remote, _) = engine
        .webdav
        .playback_tags("list", "id", prefix, 12.5)
        .await
        .unwrap();
    assert_eq!(remote.title, "Embedded");
    assert_eq!(remote.artist.as_deref(), Some("Artist"));
    assert_eq!(remote.album.as_deref(), Some("Album"));
    assert_eq!(remote.duration, Some(12.5));
    assert!(remote.has_cover);
    let (mime, image) = engine
        .webdav
        .get_track_cover("list", "id", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(mime, "image/png");
    assert_eq!(image.as_ref(), include_bytes!("../../icons/32x32.png"));
    assert_eq!(seen.try_iter().count(), 1);
    server.abort();
}

#[tokio::test]
async fn local_handoff_reads_embedded_lyrics_and_prefers_sidecars() {
    let root = tempfile::tempdir().unwrap();
    let engine = webdav_engine(root.path(), "http://127.0.0.1/", 1);
    engine
        .storage
        .write_json(
            "app-settings",
            &serde_json::json!({"appSettings":{"localMusicDirs":[root.path()]}}),
        )
        .unwrap();
    let path = root.path().join("local.flac");
    std::fs::write(&path, tagged_flac()).unwrap();
    let tags = crate::webdav::metadata::playback_file(std::fs::File::open(&path).unwrap()).unwrap();
    assert_eq!(tags.title.as_deref(), Some("Embedded"));
    assert_eq!(tags.artist.as_deref(), Some("Artist"));
    assert_eq!(tags.album.as_deref(), Some("Album"));
    assert_eq!(
        tags.cover.unwrap().1.as_ref(),
        include_bytes!("../../icons/32x32.png")
    );
    let url = url::Url::from_file_path(&path).unwrap().to_string();
    let track: NativeQueueTrack = serde_json::from_value(serde_json::json!({
        "id":"local","title":"test","type":"audio","source":"local","audioUrl":url
    }))
    .unwrap();
    for expected in ["[00:00.00]Sample", "[00:00.00]Sidecar"] {
        assert!(engine.prepare_lyrics(Some(&track)).is_none());
        engine.lyrics.retain_track(Some("local"));
        let (_, lyrics) = engine
            .lyrics
            .read(
                "local",
                crate::lyrics::LyricSource::Local(url.clone()),
                async { panic!("should not read the local file twice") },
            )
            .await
            .unwrap();
        assert_eq!(lyrics, Some(serde_json::json!(expected)));
        engine.lyrics.retain_track(None);
        std::fs::write(path.with_extension("lrc"), "[00:00.00]Sidecar").unwrap();
    }
}

#[tokio::test]
async fn local_playback_publishes_once_without_a_webview_or_lyrics_window() {
    let root = tempfile::tempdir().unwrap();
    let engine = webdav_engine(root.path(), "http://127.0.0.1/", 1);
    let path = root.path().join("art.flac");
    std::fs::write(&path, tagged_flac()).unwrap();
    let dir = root.path().to_str().unwrap();
    engine
        .storage
        .write_json(
            "app-settings",
            &serde_json::json!({
                "appSettings": { "localMusicDirs": [dir] }
            }),
        )
        .unwrap();
    // A saved queue may be ready before a local scan or the WebView.
    let id = "local";
    let src = url::Url::from_file_path(&path).unwrap().to_string();
    *engine.current_src.write() = src.clone();
    let (tx, rx) = mpsc::channel();
    *engine.smtc_tx.lock() = Some(tx);
    engine.load_file_tags(0, None, tokio_util::sync::CancellationToken::new());
    tokio::time::sleep(Duration::from_millis(20)).await;
    engine.sync_queue(
        serde_json::from_value(serde_json::json!({
            "list":[{"id":id,"type":"audio","source":"local","audioUrl":src,"title":"filename"}],
            "playId":id,"playMode":PLAY_MODE_SEQUENCE,"shouldKeepPagesOrderInRandomPlayMode":true
        }))
        .unwrap(),
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while engine.get_state().file_tags.is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let state = engine.get_state();
    assert_eq!(state.title.as_deref(), Some("Embedded"));
    assert_eq!(state.artist.as_deref(), Some("Artist"));
    assert_eq!(state.cover, Some(format!("biu-local://cover/{id}")));
    let key = state
        .file_tags
        .as_ref()
        .unwrap()
        .artwork_key
        .unwrap()
        .to_string();
    assert!(rx
        .try_iter()
        .any(|event| matches!(event, SmtcUpdate::Metadata { album: Some(a), .. } if a == "Album")));
    let jpeg = engine.system_artwork(&key).unwrap();
    assert!(jpeg.starts_with(&[0xff, 0xd8]));
    assert_eq!(engine.local_playback_cover(id, Some(256)).unwrap().1, jpeg);
    assert_eq!(
        engine.local_playback_cover(id, None).unwrap().0,
        "image/png"
    );
    assert!(engine.system_artwork("wrong").is_none());
    let json = serde_json::to_string(&state).unwrap();
    assert!(!json.contains(&key) && json.len() < 1500);
    engine.stop();
    assert!(engine.system_artwork(&key).is_none());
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
        wait_for(|s| s.file_tags.as_ref().is_some_and(|tags| {
            tags.id == "id" && tags.web_dav_list_id.as_deref() == Some("list")
        }));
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
