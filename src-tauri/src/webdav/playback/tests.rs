use super::*;
use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
use std::time::Instant;

const SRC: &str = "biu-webdav://audio/test/item";
const SIZE: usize = PREFIX * 3 + 128;
const VERSION: &str = "abcdef0123456";

fn bytes(start: usize, end: usize) -> Vec<u8> {
    (start..end).map(|i| (i % 251) as u8).collect()
}

async fn fixture(ignore_range: bool) -> (WebDavClient, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let requests = seen.clone();
    let app = Router::new().route(
        "/item",
        get(move |h: HeaderMap| {
            let range = h
                .get(RANGE)
                .map(|v| v.to_str().unwrap())
                .unwrap_or("")
                .to_owned();
            requests.lock().push(range.clone());
            async move {
                if ignore_range || range.is_empty() {
                    return bytes(0, SIZE).into_response();
                }
                let (a, b) = range
                    .strip_prefix("bytes=")
                    .unwrap()
                    .split_once('-')
                    .unwrap();
                let first = a.parse::<usize>().unwrap();
                let end = b.parse::<usize>().unwrap_or(SIZE - 1).min(SIZE - 1);
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(CONTENT_RANGE, format!("bytes {first}-{end}/{SIZE}"))],
                    bytes(first, end + 1),
                )
                    .into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (
        WebDavClient::new(
            reqwest::Client::builder().no_proxy().build().unwrap(),
            &base,
            "",
            "",
        )
        .unwrap(),
        seen,
    )
}

#[tokio::test]
async fn prefetch_is_bounded_and_playback_caches_the_same_response() {
    let (client, seen) = fixture(false).await;
    let root = tempfile::tempdir().unwrap();
    let cache = WebDavCache::new(root.path());
    let playback = Playback::default();
    for _ in 0..2 {
        playback.prefetch(
            SRC.into(),
            VERSION.into(),
            client.clone(),
            "/item".into(),
            Some(SIZE as u64),
        );
    }
    tokio::task::spawn_blocking(move || {
        // Wait for a fully primed reader so the range request log is deterministic.
        {
            let mut slots = playback.0.lock();
            let p = slots.pending.as_mut().unwrap();
            let prepared = p.receiver.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(prepared.prefix.len(), PREFIX);
            let (tx, rx) = mpsc::sync_channel(1);
            tx.send(prepared).unwrap();
            p.receiver = rx;
        }
        let mut r = playback
            .claim(SRC)
            .open(
                client,
                "/item".into(),
                Some(SIZE as u64),
                VERSION,
                Some(&cache),
            )
            .unwrap();
        let mut probe = [0; 16];
        r.seek(SeekFrom::Start(32)).unwrap();
        r.read_exact(&mut probe).unwrap();
        assert_eq!(probe.to_vec(), bytes(32, 48));
        assert_eq!(seen.lock().len(), 1);
        assert!(cache.complete_audio(VERSION, Some(SIZE as u64)).is_none());
        r.seek(SeekFrom::Start(PREFIX as u64)).unwrap();
        io::copy(&mut r, &mut io::sink()).unwrap();
        let file = cache.complete_audio(VERSION, Some(SIZE as u64)).unwrap();
        assert_eq!(std::fs::read(file).unwrap(), bytes(0, SIZE));
        assert_eq!(&*seen.lock(), &["bytes=0-524287", "bytes=524288-"]);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn early_play_reuses_pending_request_and_resume_seeks_directly() {
    let (client, seen) = fixture(false).await;
    let playback = Playback::default();
    playback.prefetch(
        SRC.into(),
        VERSION.into(),
        client.clone(),
        "/item".into(),
        None,
    );
    tokio::task::spawn_blocking(move || {
        let mut r = playback
            .claim(SRC)
            .open(client, "/item".into(), None, VERSION, None)
            .unwrap();
        let mut b = [0; 256];
        r.read_exact(&mut b).unwrap();
        r.rewind().unwrap();
        r.read_exact(&mut b).unwrap();
        assert_eq!(seen.lock().len(), 1);
        r.seek(SeekFrom::Start(1_000_000)).unwrap();
        r.read_exact(&mut b).unwrap();
        assert_eq!(b.to_vec(), bytes(1_000_000, 1_000_256));
        assert_eq!(seen.lock()[1], "bytes=1000000-");
        assert!(r.writer.is_none());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn click_takes_the_available_prefix_before_slow_second_chunk() {
    use futures_util::{stream, StreamExt};
    use tokio::sync::Notify;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (entered, gate) = (started.clone(), release.clone());
    let app = Router::new().route(
        "/item",
        get(move || {
            let (entered, gate) = (entered.clone(), gate.clone());
            async move {
                let first = stream::once(async { Ok::<_, io::Error>(Bytes::from_static(b"head")) });
                let tail = stream::once(async move {
                    entered.notify_one();
                    gate.notified().await;
                    Ok::<_, io::Error>(Bytes::from_static(b"tail"))
                });
                axum::body::Body::from_stream(first.chain(tail))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = WebDavClient::new(
        reqwest::Client::builder().no_proxy().build().unwrap(),
        &base,
        "",
        "",
    )
    .unwrap();
    let playback = Playback::default();
    playback.prefetch(
        SRC.into(),
        VERSION.into(),
        client.clone(),
        "/item".into(),
        Some(8),
    );
    tokio::time::timeout(Duration::from_secs(3), started.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    let reader = tokio::task::spawn_blocking(move || {
        let mut reader = playback
            .claim(SRC)
            .open(client, "/item".into(), Some(8), VERSION, None)
            .unwrap();
        let mut buf = [0; 4];
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"head");
        reader
    });
    let result = tokio::time::timeout(Duration::from_secs(2), reader).await;
    release.notify_one();
    let mut reader = result.unwrap().unwrap();
    tokio::task::spawn_blocking(move || {
        let mut buf = [0; 4];
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"tail");
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn live_spectrum_reuses_playback_bytes_without_a_second_request() {
    let (client, seen) = fixture(false).await;
    tokio::task::spawn_blocking(move || {
        let mut player = Playback::default()
            .claim(SRC)
            .open(client, "/item".into(), None, VERSION, None)
            .unwrap();
        let (mut monitor, guard) = player.feed.monitor();
        let mut buf = [0; 16384];
        let mut check = [0; 16384];
        for _ in 0..48 {
            player.read_exact(&mut buf).unwrap();
            monitor.read_exact(&mut check).unwrap();
            assert_eq!(buf, check);
        }
        drop(guard);
        assert_eq!(monitor.read(&mut check).unwrap(), 0);
        assert_eq!(seen.lock().len(), 1);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ignores_range_without_reopening_for_forward_seeks() {
    let (client, seen) = fixture(true).await;
    tokio::task::spawn_blocking(move || {
        let mut r = Playback::default()
            .claim(SRC)
            .open(client, "/item".into(), None, VERSION, None)
            .unwrap();
        let mut b = [0; 8];
        r.read_exact(&mut b).unwrap();
        r.seek(SeekFrom::Start(900_000)).unwrap();
        r.read_exact(&mut b).unwrap();
        assert_eq!(b.to_vec(), bytes(900_000, 900_008));
        assert_eq!(seen.lock().len(), 1);
    })
    .await
    .unwrap();
}

#[test]
fn switching_sources_cancels_the_previous_reader() {
    let playback = Playback::default();
    let lease = playback.claim(SRC);
    playback.claim("another");
    let start = Instant::now();
    let result = wait::<()>(&lease.cancel, std::future::pending());
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
    assert!(start.elapsed() < Duration::from_secs(1));
}

#[test]
fn cache_never_publishes_sparse_or_invalidated_data() {
    let root = tempfile::tempdir().unwrap();
    let cache = WebDavCache::new(root.path());
    let writer = cache
        .start_audio(VERSION, 12)
        .unwrap()
        .append(0, b"abc")
        .unwrap();
    let writer = writer.append(9, b"jkl").unwrap();
    assert!(cache.complete_audio(VERSION, Some(12)).is_none());
    let writer = writer.append(2, b"cdef").unwrap();
    assert!(writer.append(6, b"ghi").is_none());
    assert_eq!(
        std::fs::read(cache.complete_audio(VERSION, Some(12)).unwrap()).unwrap(),
        b"abcdefghijkl"
    );
    let old = cache
        .start_audio("abcd", 6)
        .unwrap()
        .append(0, b"abc")
        .unwrap();
    cache.clear().unwrap();
    assert!(old.append(3, b"def").is_none());
    assert!(cache.complete_audio("abcd", Some(6)).is_none());
}
