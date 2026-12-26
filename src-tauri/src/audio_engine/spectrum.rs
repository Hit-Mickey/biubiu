//! libmpv owns playback and the clock. Only the visible spectrum needs PCM.
//! This optional analyser has no audio output and never blocks the player.
use super::{AudioEngineHandle, Ordering};
use rustfft::{num_complex::Complex, FftPlanner};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::Emitter;

#[derive(Default)]
pub(super) struct Spectrum {
    // Dropping the sender releases the child even if a pipe read is blocked.
    running: Option<(u64, mpsc::Sender<()>)>,
}

impl Spectrum {
    pub(super) fn update(
        &mut self,
        engine: &Arc<AudioEngineHandle>,
        src: &str,
        feed: Option<&super::Feed>,
    ) {
        let core = &engine.core;
        let visible = core.fft_enabled.load(Ordering::Relaxed);
        #[cfg(target_os = "android")]
        let visible = visible && crate::android::foreground();
        if !visible || !core.is_playing.load(Ordering::Relaxed) {
            self.running = None;
            return;
        }
        let timeline = core.timeline.load(Ordering::SeqCst);
        if self.running.as_ref().is_some_and(|(t, _)| *t == timeline) {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.running = Some((timeline, tx));
        let engine = engine.clone();
        let src = src.to_owned();
        let feed = feed.cloned();
        let _ = std::thread::Builder::new()
            .name("biubiu-spectrum".into())
            .spawn(move || {
                let _ = analyse(engine, timeline, src, feed, rx);
            });
    }
}

fn analyse(
    engine: Arc<AudioEngineHandle>,
    timeline: u64,
    src: String,
    feed: Option<super::Feed>,
    stop: mpsc::Receiver<()>,
) -> Option<()> {
    let app = engine.app_handle.read().clone()?;
    let start = engine.core.current_secs();
    let mut cmd = Command::new(engine.ffmpeg_path.read().as_os_str());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args(["-nostdin", "-loglevel", "error"]);
    // Keep URLs, credentials and Android file permissions inside the app.
    let mut monitor_guard = None;
    let mut pipe: Option<Box<dyn Read + Send>> = if let Some(feed) = feed {
        let (monitor, guard) = feed.monitor();
        monitor_guard = Some(guard);
        Some(Box::new(monitor))
    } else if src.starts_with("http://127.0.0.1:") {
        Some(Box::new(
            crate::http_audio::HttpAudio::open(
                engine.http.media_client(true).ok()?,
                src.clone(),
                Default::default(),
            )
            .ok()?,
        ))
    } else if src.starts_with("https://") || src.starts_with("http://") {
        Some(Box::new(super::open_http(&engine, &src).ok()?))
    } else {
        None
    };
    #[cfg(target_os = "android")]
    if src.starts_with("content://") {
        pipe = Some(Box::new(crate::android::open_document(&src).ok()?));
    }
    let seek = format!("{start:.3}");
    if pipe.is_some() {
        cmd.args(["-i", "pipe:0", "-ss", &seek])
            .stdin(Stdio::piped());
    } else {
        cmd.args(["-ss", &seek, "-i", &src]).stdin(Stdio::null());
    }
    if stop
        .try_recv()
        .is_err_and(|e| e == mpsc::TryRecvError::Disconnected)
    {
        return None;
    }
    let mut child = cmd
        .args(["-vn", "-f", "f32le", "-ac", "1", "-ar", "24000", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let (Some(mut reader), Some(mut stdin)) = (pipe.take(), child.stdin.take()) {
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut reader, &mut stdin);
        });
    }
    let mut stdout = child.stdout.take().unwrap();
    let _ = std::thread::spawn(move || {
        let _monitor_guard = monitor_guard;
        while stop.recv_timeout(Duration::from_millis(200)) == Err(mpsc::RecvTimeoutError::Timeout)
        {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    });
    let fft = FftPlanner::<f32>::new().plan_fft_forward(512);
    let window: [f32; 512] =
        std::array::from_fn(|i| 0.5 * (1.0 - (std::f32::consts::TAU * i as f32 / 511.0).cos()));
    let mut buf = [Complex::default(); 512];
    let mut samples = [0u8; 800 * 4];
    let mut frame = 0_u64;
    let core = &engine.core;
    while stdout.read_exact(&mut samples).is_ok() {
        let time = start + frame as f64 / 30.0;
        frame += 1;
        while core.current_secs() < time
            && core.timeline.load(Ordering::SeqCst) == timeline
            && core.fft_enabled.load(Ordering::Relaxed)
            && core.is_playing.load(Ordering::Relaxed)
        {
            std::thread::sleep(Duration::from_millis(15));
        }
        if core.timeline.load(Ordering::SeqCst) != timeline
            || !core.fft_enabled.load(Ordering::Relaxed)
            || !core.is_playing.load(Ordering::Relaxed)
        {
            break;
        }
        if core.current_secs() - time > 0.08 {
            continue;
        }
        for (i, s) in samples.as_chunks::<4>().0.iter().take(512).enumerate() {
            buf[i] = Complex::new(f32::from_le_bytes(*s) * window[i], 0.0);
        }
        fft.process(&mut buf);
        let bars: Vec<u8> = buf[..256]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|bins| {
                let mag = bins.iter().map(|v| v.norm()).fold(0.0, f32::max) / 256.0;
                let db = 20.0 * mag.max(1e-6).log10();
                (((db + 85.0) / 65.0).clamp(0.0, 1.0) * 255.0).round() as u8
            })
            .collect();
        let _ = app.emit("audio://fft", bars);
    }
    Some(())
}
