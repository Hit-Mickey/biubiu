//! Share the decoder's prefix and live bytes with the optional FFT analyser.
//! The player must never wait for FFmpeg. A late or slow analyser can resume
//! its own range at the first unavailable byte without reopening byte zero.
use super::*;
use parking_lot::Condvar;
use std::collections::VecDeque;
use std::sync::Weak;

const WINDOW: usize = 256 * 1024;

struct Window {
    start: u64,
    bytes: VecDeque<u8>,
}

struct Source {
    client: WebDavClient,
    path: String,
    length: Option<u64>,
    cancel: CancellationToken,
    head: Mutex<Vec<u8>>,
    live: Mutex<Weak<(Mutex<Window>, Condvar)>>,
}

#[derive(Clone)]
pub(crate) struct Feed(Arc<Source>);

impl Feed {
    pub(super) fn new(
        client: WebDavClient,
        path: String,
        length: Option<u64>,
        cancel: CancellationToken,
        head: Vec<u8>,
    ) -> Self {
        Self(Arc::new(Source {
            client,
            path,
            length,
            cancel,
            head: Mutex::new(head),
            live: Default::default(),
        }))
    }

    pub(super) fn prefix(&self, pos: u64, out: &mut [u8]) -> usize {
        let head = self.0.head.lock();
        if pos >= head.len() as u64 {
            return 0;
        }
        let n = out.len().min(head.len() - pos as usize);
        out[..n].copy_from_slice(&head[pos as usize..pos as usize + n]);
        n
    }

    pub(super) fn receive(&self, pos: u64, bytes: &[u8]) {
        if pos < PREFIX as u64 {
            let mut head = self.0.head.lock();
            if pos == head.len() as u64 {
                let n = bytes.len().min(PREFIX - head.len());
                head.extend_from_slice(&bytes[..n]);
            }
        }
        let Some(live) = self.0.live.lock().upgrade() else {
            return;
        };
        let mut w = live.0.lock();
        if w.start + w.bytes.len() as u64 != pos {
            w.bytes.clear();
            w.start = pos;
        }
        let excess = (w.bytes.len() + bytes.len()).saturating_sub(WINDOW);
        let discard = excess.min(w.bytes.len());
        w.bytes.drain(..discard);
        w.start += excess as u64;
        w.bytes.extend(&bytes[excess - discard..]);
        live.1.notify_one();
    }

    pub(crate) fn monitor(&self) -> (impl Read + Send + 'static, tokio_util::sync::DropGuard) {
        let live = Arc::new((
            Mutex::new(Window {
                start: 0,
                bytes: VecDeque::with_capacity(WINDOW),
            }),
            Condvar::new(),
        ));
        *self.0.live.lock() = Arc::downgrade(&live);
        let cancel = self.0.cancel.child_token();
        let monitor = Monitor {
            source: Arc::downgrade(&self.0),
            live,
            cancel: cancel.clone(),
            position: 0,
            fallback: None,
        };
        (monitor, cancel.drop_guard())
    }
}

struct Monitor {
    source: Weak<Source>,
    cancel: CancellationToken,
    live: Arc<(Mutex<Window>, Condvar)>,
    position: u64,
    fallback: Option<HttpAudio>,
}

impl Read for Monitor {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() || self.cancel.is_cancelled() {
            return Ok(0);
        }
        if let Some(stream) = self.fallback.as_mut() {
            return stream.read(out);
        }
        let Some(source) = self.source.upgrade() else {
            return Ok(0);
        };
        if source.length.is_some_and(|len| self.position >= len) {
            return Ok(0);
        }
        let n = Feed(source.clone()).prefix(self.position, out);
        if n > 0 {
            self.position += n as u64;
            return Ok(n);
        }
        let mut w = self.live.0.lock();
        if w.bytes.is_empty() || self.position == w.start + w.bytes.len() as u64 {
            self.live.1.wait_for(&mut w, Duration::from_secs(2));
        }
        if let Some(i) = self
            .position
            .checked_sub(w.start)
            .filter(|&n| n < w.bytes.len() as u64)
        {
            let (a, b) = w.bytes.as_slices();
            let i = i as usize;
            let mut bytes = if i < a.len() {
                &a[i..]
            } else {
                &b[i - a.len()..]
            };
            let n = bytes.read(out)?;
            self.position += n as u64;
            return Ok(n);
        }
        drop(w);
        if Arc::strong_count(&source) == 1
            || self.cancel.is_cancelled()
            || !source.live.lock().ptr_eq(&Arc::downgrade(&self.live))
        {
            return Ok(0);
        }
        let mut stream = open(
            source.client.clone(),
            source.path.clone(),
            source.length,
            self.position,
            self.cancel.clone(),
            Purpose::Spectrum,
        )?;
        let n = stream.read(out)?;
        self.fallback = Some(stream);
        Ok(n)
    }
}

#[test]
fn long_stream_keeps_only_prefix_and_visible_spectrum_window() {
    let client = WebDavClient::new(reqwest::Client::new(), "http://127.0.0.1/", "", "").unwrap();
    let feed = Feed::new(
        client,
        "/silent".into(),
        None,
        CancellationToken::new(),
        Vec::with_capacity(PREFIX),
    );
    assert!(feed.0.live.lock().upgrade().is_none());
    let monitor = feed.monitor();
    let chunk = [0; 32 * 1024];
    for index in 0..4096 {
        feed.receive((index * chunk.len()) as u64, &chunk);
    }
    assert_eq!(feed.0.head.lock().capacity(), PREFIX);
    {
        let live = feed.0.live.lock().upgrade().unwrap();
        let window = live.0.lock();
        assert_eq!(window.bytes.capacity(), WINDOW);
        assert_eq!(window.start + window.bytes.len() as u64, 128 * 1024 * 1024);
    }
    drop(monitor);
    assert!(feed.0.live.lock().upgrade().is_none());
}
