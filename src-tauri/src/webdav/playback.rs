//! WebDAV streams used directly by the mpv read callbacks. Only the player
//! and a single speculative reader can retain a prefix. Neither buffers a file.
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use axum::body::Bytes;
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, CONTENT_RANGE, RANGE};
use tokio_util::sync::CancellationToken;

use super::cache::{AudioWriter, WebDavCache};
use super::client::WebDavClient;
use crate::http_audio::{AudioResponse, HttpAudio};

const PREFIX: usize = 512 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
// Reconnect a silent socket while mpv still has some audio in its queue.
const CHUNK_TIMEOUT: Duration = Duration::from_secs(4);
mod monitor;
pub(crate) use monitor::Feed;

#[cfg(test)]
mod tests;

struct Body {
    response: reqwest::Response,
    chunk: Bytes,
    cancel: CancellationToken,
    handoff: Option<CancellationToken>,
}

// Called only from the blocking prefetch worker and mpv's own threads.
// Bound individual reads, not the total duration of a song.
fn wait<T>(
    cancel: &CancellationToken,
    timeout: Duration,
    operation: impl std::future::Future<Output = io::Result<T>>,
) -> io::Result<T> {
    tauri::async_runtime::block_on(async {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(io::ErrorKind::ConnectionAborted.into()),
            result = tokio::time::timeout(timeout, operation) =>
                result.unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into())),
        }
    })
}

impl Read for Body {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.chunk.is_empty() {
            let Some(chunk) = wait(&self.cancel, CHUNK_TIMEOUT, async {
                let read = self.response.chunk();
                let result =
                    if let Some(signal) = self.handoff.as_ref().filter(|s| !s.is_cancelled()) {
                        tokio::select! {
                            result = read => result,
                            _ = signal.cancelled() => return Err(io::ErrorKind::WouldBlock.into()),
                        }
                    } else {
                        read.await
                    };
                result.map_err(|err| io::Error::other(err.without_url()))
            })?
            else {
                return Ok(0);
            };
            self.chunk = chunk;
        }
        let n = out.len().min(self.chunk.len());
        out[..n].copy_from_slice(&self.chunk.split_to(n));
        Ok(n)
    }
}

enum Purpose {
    Playback,
    Prefetch(CancellationToken),
    Spectrum,
}

fn open(
    client: WebDavClient,
    path: String,
    size: Option<u64>,
    position: u64,
    cancel: CancellationToken,
    purpose: Purpose,
) -> io::Result<HttpAudio> {
    let (playback, requested) = match purpose {
        Purpose::Playback => (Some(cancel.clone()), None),
        Purpose::Prefetch(handoff) => (None, Some(handoff)),
        Purpose::Spectrum => (None, None),
    };
    HttpAudio::from_source(size, position, playback, move |start| {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        if let Some(start) = start {
            let range = if requested.as_ref().is_some_and(|s| !s.is_cancelled()) {
                format!("bytes={start}-{}", PREFIX - 1)
            } else {
                format!("bytes={start}-")
            };
            headers.insert(
                RANGE,
                HeaderValue::from_str(&range).map_err(io::Error::other)?,
            );
        }
        let response = wait(&cancel, CONNECT_TIMEOUT, async {
            client
                .request(&path, reqwest::Method::GET, Some(headers), None, true)
                .await
                .map_err(io::Error::other)
        })?;
        Ok(AudioResponse {
            status: response.status(),
            length: response.content_length(),
            range: response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned),
            body: Box::new(Body {
                response,
                chunk: Bytes::new(),
                cancel: cancel.clone(),
                handoff: requested.clone(),
            }),
        })
    })
}

struct Prepared {
    stream: HttpAudio,
    prefix: Vec<u8>,
}

struct Pending {
    src: String,
    version: String,
    cancel: CancellationToken,
    requested: CancellationToken,
    receiver: mpsc::Receiver<Prepared>,
}

#[derive(Default)]
struct Slots {
    pending: Option<Pending>,
    active: CancellationToken,
}

#[derive(Default)]
pub(crate) struct Playback(Mutex<Slots>);

pub(crate) struct Lease {
    cancel: CancellationToken,
    pending: Option<Pending>,
}

impl Playback {
    pub fn prefetch(
        &self,
        src: String,
        version: String,
        client: WebDavClient,
        path: String,
        size: Option<u64>,
    ) {
        let mut slots = self.0.lock();
        if let Some(old) = slots.pending.as_ref() {
            if old.version == version && old.src == src {
                return;
            }
            old.cancel.cancel();
        }
        let (tx, receiver) = mpsc::sync_channel(1);
        let requested = CancellationToken::new();
        let cancel = CancellationToken::new();
        slots.pending = Some(Pending {
            src,
            version,
            cancel: cancel.clone(),
            requested: requested.clone(),
            receiver,
        });
        drop(slots);
        tauri::async_runtime::spawn_blocking(move || {
            let Ok(mut stream) = open(
                client,
                path,
                size,
                0,
                cancel.clone(),
                Purpose::Prefetch(requested.clone()),
            ) else {
                return;
            };
            let limit = stream
                .byte_len()
                .unwrap_or(PREFIX as u64)
                .min(PREFIX as u64) as usize;
            let mut prefix = Vec::with_capacity(limit);
            let mut buf = [0; 16 * 1024];
            while prefix.len() < limit && !requested.is_cancelled() && !cancel.is_cancelled() {
                let len = buf.len().min(limit - prefix.len());
                match stream.read(&mut buf[..len]) {
                    Ok(0) => break,
                    Ok(n) => prefix.extend_from_slice(&buf[..n]),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => return,
                }
            }
            // Hand the response to an early click immediately. Once primed,
            // release the socket, especially for servers that ignored Range.
            if !requested.is_cancelled() {
                stream.close_response();
            }
            let _ = tx.send(Prepared { stream, prefix });
        });
    }

    pub fn discard(&self) {
        if let Some(old) = self.0.lock().pending.take() {
            old.cancel.cancel();
        }
    }

    // Called under the engine's generation lock, before spawning the new player.
    pub fn claim(&self, src: &str) -> Lease {
        let mut slots = self.0.lock();
        slots.active.cancel();
        let pending = slots.pending.take().filter(|p| {
            if p.src == src {
                p.requested.cancel();
                true
            } else {
                p.cancel.cancel();
                false
            }
        });
        slots.active = pending
            .as_ref()
            .map(|p| p.cancel.clone())
            .unwrap_or_default();
        Lease {
            cancel: slots.active.clone(),
            pending,
        }
    }
}

impl Lease {
    pub fn open(
        &mut self,
        client: WebDavClient,
        path: String,
        size: Option<u64>,
        version: &str,
        cache: Option<&WebDavCache>,
    ) -> io::Result<Reader> {
        let prepared = self
            .pending
            .take()
            .filter(|p| p.version == version)
            .and_then(|p| p.receiver.recv().ok());
        let Prepared { stream, prefix } = match prepared {
            Some(mut p) => {
                p.stream.enable_playback_recovery(self.cancel.clone());
                p
            }
            None => Prepared {
                stream: open(
                    client.clone(),
                    path.clone(),
                    size,
                    0,
                    self.cancel.clone(),
                    Purpose::Playback,
                )?,
                prefix: Vec::with_capacity(
                    size.unwrap_or(PREFIX as u64).min(PREFIX as u64) as usize
                ),
            },
        };
        let mut writer = stream
            .byte_len()
            .filter(|n| size.is_none_or(|expected| expected == 0 || *n == expected))
            .and_then(|len| cache?.start_audio(version, len));
        if !prefix.is_empty() {
            writer = writer.and_then(|writer| writer.append(0, &prefix));
        }
        let feed = Feed::new(client, path, stream.byte_len(), self.cancel.clone(), prefix);
        Ok(Reader {
            stream,
            feed,
            writer,
            position: 0,
        })
    }
}

pub(crate) struct Reader {
    stream: HttpAudio,
    pub feed: Feed,
    writer: Option<AudioWriter>,
    position: u64,
}

impl Reader {
    pub fn byte_len(&self) -> Option<u64> {
        self.stream.byte_len()
    }
}

impl Read for Reader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let pos = self.position;
        let mut count = self.feed.prefix(pos, out);
        if let Some(file) = self.writer.as_mut().filter(|_| count == 0) {
            match file.read_at(pos, out) {
                Ok(n) => count = n,
                Err(_) => self.writer = None,
            }
        }
        if count == 0 && !out.is_empty() {
            self.stream.seek(SeekFrom::Start(pos))?;
            count = self.stream.read(out)?;
            if count > 0 {
                self.feed.receive(pos, &out[..count]);
                self.writer = self
                    .writer
                    .take()
                    .and_then(|file| file.append(pos, &out[..count]));
            }
        }
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for Reader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.stream.seek(SeekFrom::Start(self.position))?;
        self.position = self.stream.seek(from)?;
        Ok(self.position)
    }
}
