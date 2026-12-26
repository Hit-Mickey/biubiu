use super::*;
use serde_json::json;
use std::cell::Cell;

fn task(status: &str) -> FullMediaDownloadTask {
    serde_json::from_value(json!({
        "id": "sample", "outputFileType": "video", "title": "示例",
        "cover": "cover", "bvid": "BV123", "cid": 42, "createdTime": 10,
        "audioCodecs": "aac", "audioBandwidth": 192000,
        "videoResolution": "1920*1080", "videoFrameRate": "30",
        "audioUrl": "audio-source", "videoUrl": "video-source",
        "saveDir": "output", "savePath": "output/sample.mp4", "fileName": "sample.mp4",
        "tempDir": "staging", "audioTempPath": "staging/audio", "videoTempPath": "staging/video",
        "status": status, "totalBytes": 12, "audioTotalBytes": 8, "videoTotalBytes": 4,
        "chunks": [
            {"type": "audio", "name": "a0", "start": 0, "end": 3, "done": false},
            {"type": "audio", "name": "a1", "start": 4, "end": 7, "done": true},
            {"type": "video", "name": "v0", "start": 0, "end": 3, "done": true}
        ]
    }))
    .unwrap()
}

fn manager(dir: &Path, saved: Value) -> Arc<DownloadManager> {
    let storage = Arc::new(StorageManager::new(dir.into()).unwrap());
    storage.write_json("media-downloads", &saved).unwrap();
    let http = Arc::new(BiliHttpClient::new(dir.into(), Default::default()).unwrap());
    DownloadManager::new(storage, http, PathBuf::new())
}

#[tokio::test]
async fn only_four_unfinished_chunks_are_claimed_until_a_slot_opens() {
    assert_eq!(CHUNK_SIZE, 10 * 1024 * 1024);
    let mut chunks = Vec::new();
    build_chunks(&mut chunks, "audio", CHUNK_SIZE);
    build_chunks(&mut chunks, "video", 512 * CHUNK_SIZE + 1);
    assert_eq!(chunks[0].end, CHUNK_SIZE - 1);
    assert_eq!(chunks[1].start, 0);
    assert_eq!(chunks[513].start, 512 * CHUNK_SIZE);
    assert_eq!(chunks[513].end, 512 * CHUNK_SIZE);
    chunks[0].done = true;
    chunks[3].done = true;

    let pending = chunks.len() - 2;
    let claimed = Cell::new(0);
    let gate = &Semaphore::new(0);
    let cancel = CancellationToken::new();
    {
        let work = run_pending_chunks(
            &mut chunks,
            &cancel,
            |chunk| {
                assert!(!chunk.done);
                claimed.set(claimed.get() + 1);
                async move {
                    gate.acquire().await.unwrap().forget();
                    chunk.done = true;
                    Ok(())
                }
            },
            || {},
        );
        tokio::pin!(work);
        assert!(futures_util::poll!(work.as_mut()).is_pending());
        assert_eq!(claimed.get(), 4);
        gate.add_permits(1);
        assert!(futures_util::poll!(work.as_mut()).is_pending());
        assert_eq!(claimed.get(), 5);
        gate.add_permits(pending - 1);
        work.await.unwrap();
    }
    assert_eq!(claimed.get(), pending);
    assert!(chunks.iter().all(|chunk| chunk.done));
}

#[tokio::test]
async fn cancellation_and_errors_stop_claiming_chunks() {
    let mut chunks = Vec::new();
    build_chunks(&mut chunks, "audio", 20 * CHUNK_SIZE);
    let cancel = CancellationToken::new();
    let claimed = Cell::new(0);
    {
        let work = run_pending_chunks(
            &mut chunks,
            &cancel,
            |_| {
                claimed.set(claimed.get() + 1);
                std::future::pending()
            },
            || {},
        );
        tokio::pin!(work);
        assert!(futures_util::poll!(work.as_mut()).is_pending());
        cancel.cancel();
        work.await.unwrap();
    }
    assert_eq!(claimed.get(), 4);
    assert!(chunks.iter().all(|chunk| !chunk.done));

    claimed.set(0);
    let error = run_pending_chunks(
        &mut chunks,
        &CancellationToken::new(),
        |_| {
            claimed.set(claimed.get() + 1);
            std::future::ready(Err("failed".to_string()))
        },
        || {},
    )
    .await
    .unwrap_err();
    assert_eq!(error, "failed");
    assert!(claimed.get() <= 4);
}

#[test]
fn progress_keeps_chunk_storage_and_cancelled_runs_cannot_overwrite_pause() {
    let root = tempfile::tempdir().unwrap();
    let mut running = task("downloading");
    let mgr = manager(root.path(), json!({"downloads": {"sample": running}}));
    let cancel = CancellationToken::new();
    mgr.sync_task(&running, &cancel, true);
    let chunks = mgr.tasks.read()["sample"].chunks.as_ptr();
    mgr.sync_download_progress("sample", 9, &cancel);
    assert_eq!(mgr.tasks.read()["sample"].chunks.as_ptr(), chunks);
    assert_eq!(mgr.tasks.read()["sample"].downloaded_bytes, 9);
    assert_eq!(mgr.get_task_list()[0].download_progress, Some(75));

    running.merge_progress = 25;
    mgr.sync_merge_progress(&running, &cancel, false);
    assert_eq!(mgr.tasks.read()["sample"].chunks.as_ptr(), chunks);
    assert_eq!(mgr.get_task_list()[0].merge_progress, Some(25));
    mgr.cancels.lock().insert("sample".into(), cancel.clone());
    mgr.pause_task("sample");
    mgr.sync_download_progress("sample", 12, &cancel);
    mgr.sync_task(&running, &cancel, true);
    let paused = &mgr.get_task_list()[0];
    assert_eq!(paused.status, "downloadPaused");
    assert_eq!(paused.download_progress, Some(75));
    assert_eq!(paused.merge_progress, Some(25));
}

#[tokio::test]
async fn resume_rechecks_files_and_merges_each_stream_in_order() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let mut running = task("downloading");
    let mgr = manager(dir, json!({"downloads": {"sample": running}}));
    let cancel = CancellationToken::new();
    running.temp_dir = Some(dir.to_string_lossy().into_owned());
    running.audio_temp_path = Some(dir.join("audio").to_string_lossy().into_owned());
    running.video_temp_path = Some(dir.join("video").to_string_lossy().into_owned());
    running.audio_url = None;
    running.video_url = None;
    std::fs::write(dir.join("a0"), b"abcd").unwrap();
    std::fs::write(dir.join("a1"), b"ef").unwrap();
    std::fs::write(dir.join("v0"), b"12345").unwrap();

    // Missing URLs stop the attempt before any HTTP request.
    assert!(mgr
        .download_chunks(&mut running, dir, &cancel)
        .await
        .is_err());
    assert_eq!(running.downloaded_bytes, 6);
    assert_eq!(running.download_progress, 50);
    assert!(running.chunks[0].done);
    assert!(!running.chunks[1].done);
    assert!(!running.chunks[2].done);
    assert_eq!(std::fs::read(dir.join("a1")).unwrap(), b"ef");
    assert!(!dir.join("v0").exists());

    std::fs::write(dir.join("a1"), b"efgh").unwrap();
    std::fs::write(dir.join("v0"), b"1234").unwrap();
    mgr.download_chunks(&mut running, dir, &cancel)
        .await
        .unwrap();
    assert_eq!(running.download_progress, 100);
    assert!(running.chunks.iter().all(|c| c.done));
    std::fs::write(dir.join("audio"), b"ABCDx").unwrap();
    running.status = "merging".into();
    mgr.sync_task(&running, &cancel, true);
    mgr.merge_chunks(&mut running, &cancel).await.unwrap();
    assert_eq!(std::fs::read(dir.join("audio")).unwrap(), b"ABCDefgh");
    assert_eq!(std::fs::read(dir.join("video")).unwrap(), b"1234");
    assert_eq!(running.chunks.capacity(), 0);
    assert_eq!(mgr.get_task_list()[0].merge_progress, Some(100));
    for name in ["a0", "a1", "v0"] {
        assert!(!dir.join(name).exists());
    }
}

#[tokio::test]
async fn only_the_active_run_can_complete_and_release_staging_data() {
    let root = tempfile::tempdir().unwrap();
    let converting = task("converting");
    let mgr = manager(root.path(), json!({"downloads": {"sample": converting}}));
    let old = CancellationToken::new();
    old.cancel();
    mgr.complete_task("sample", converting.clone(), &old).await;
    assert_eq!(mgr.get_task_list()[0].status, "convertPaused");
    assert_eq!(mgr.tasks.read()["sample"].chunks.len(), 3);
    assert!(mgr.tasks.read()["sample"].video_temp_path.is_some());

    mgr.complete_task("sample", converting, &CancellationToken::new())
        .await;
    let tasks = mgr.tasks.read();
    let done = &tasks["sample"];
    assert_eq!(done.status, "completed");
    assert_eq!(done.download_progress, 100);
    assert_eq!(done.merge_progress, 100);
    assert_eq!(done.convert_progress, 100);
    assert_eq!(done.save_path.as_deref(), Some("output/sample.mp4"));
    assert_eq!(done.chunks.capacity(), 0);
    assert!(done.temp_dir.is_none() && done.video_url.is_none());
}

#[test]
fn history_keeps_public_fields_and_only_releases_completed_transfers() {
    let root = tempfile::tempdir().unwrap();
    let completed = task("completed");
    let mut legacy = task("merging");
    legacy.id = "legacy".into();
    legacy.created_time = Some(1);
    let mgr = manager(
        root.path(),
        json!({
            "downloads": {"sample": completed},
            "downloads.legacy": legacy
        }),
    );
    let list = mgr.get_task_list();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, "legacy");
    assert_eq!(list[0].status, "mergePaused");
    assert_eq!(
        serde_json::to_value(&list[1]).unwrap(),
        serde_json::to_value(completed.to_public()).unwrap()
    );
    assert_eq!(mgr.tasks.read()["sample"].chunks.capacity(), 0);
    mgr.tasks.write().get_mut("legacy").unwrap().status = "converting".into();
    mgr.save_tasks_snapshot();
    assert_eq!(mgr.tasks.read()["legacy"].status, "converting");
    let live = mgr.tasks.read()["legacy"].to_public();
    assert_eq!(serde_json::to_value(live).unwrap()["status"], "converting");
    let saved = mgr.storage.read_json("media-downloads").unwrap().unwrap();
    let done = &saved["downloads"]["sample"];
    assert_eq!(done["savePath"], "output/sample.mp4");
    assert_eq!(done["saveDir"], "output");
    assert_eq!(done["fileName"], "sample.mp4");
    assert_eq!(done["chunks"], json!([]));
    for key in [
        "audioUrl",
        "videoUrl",
        "audioTempPath",
        "videoTempPath",
        "tempDir",
    ] {
        assert!(done[key].is_null());
        assert!(saved["downloads"]["legacy"][key].is_string());
    }
    assert_eq!(saved["downloads"]["legacy"]["status"], "convertPaused");
    assert_eq!(saved["downloads"]["legacy"]["chunks"], json!(legacy.chunks));
    for status in [
        "waiting",
        "downloading",
        "failed",
        "downloadPaused",
        "convertPaused",
    ] {
        let mut unfinished = task(status);
        let before = serde_json::to_value(&unfinished).unwrap();
        unfinished.release_completed_data();
        assert_eq!(serde_json::to_value(unfinished).unwrap(), before);
    }
}
