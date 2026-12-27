use std::io::{self, Read, Seek, SeekFrom};
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, ACCEPT_ENCODING, CONTENT_RANGE, RANGE};
use reqwest::StatusCode;
use tokio_util::sync::CancellationToken;

pub(crate) struct AudioResponse {
    pub status: StatusCode,
    pub length: Option<u64>,
    pub range: Option<String>,
    pub body: Box<dyn Read + Send>,
}

// WebDAV and ordinary HTTP share the same seek, validation and reconnect logic.
// A transport takes an optional Range start and returns a streaming response.
pub struct HttpAudio {
    fetch: Box<dyn Fn(Option<u64>) -> io::Result<AudioResponse> + Send>,
    response: Option<Box<dyn Read + Send>>,
    response_end: Option<u64>,
    position: u64,
    stream_position: u64,
    length: Option<u64>,
    use_range: bool,
    playback: Option<CancellationToken>,
}

impl HttpAudio {
    pub fn byte_len(&self) -> Option<u64> {
        self.length
    }

    pub fn open(client: Client, url: String, headers: HeaderMap) -> io::Result<Self> {
        Self::open_sized(client, url, headers, None)
    }

    pub fn open_sized(
        client: Client,
        url: String,
        headers: HeaderMap,
        length: Option<u64>,
    ) -> io::Result<Self> {
        Self::from_source(length, 0, None, move |start| {
            let mut request = client
                .get(&url)
                .headers(headers.clone())
                .header(ACCEPT_ENCODING, "identity");
            if let Some(start) = start {
                request = request.header(RANGE, format!("bytes={start}-"));
            }
            let response = request
                .send()
                .map_err(|e| io::Error::other(e.without_url()))?;
            Ok(AudioResponse {
                status: response.status(),
                length: response.content_length(),
                range: response
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned),
                body: Box::new(response),
            })
        })
    }

    pub(crate) fn from_source(
        length: Option<u64>,
        position: u64,
        playback: Option<CancellationToken>,
        fetch: impl Fn(Option<u64>) -> io::Result<AudioResponse> + Send + 'static,
    ) -> io::Result<Self> {
        let mut reader = Self {
            fetch: Box::new(fetch),
            response_end: None,
            response: None,
            position,
            stream_position: 0,
            length: length.filter(|n| *n > 0),
            use_range: true,
            playback,
        };
        reader.retry(|s| s.connect())?;
        Ok(reader)
    }

    pub(crate) fn close_response(&mut self) {
        self.response = None;
    }

    // Only a claimed WebDAV decoder may wait through a network handover.
    // Speculative reads, spectrum analysis and ordinary HTTP keep short retries.
    pub(crate) fn enable_playback_recovery(&mut self, cancel: CancellationToken) {
        self.playback = Some(cancel);
    }

    fn retry_delay(&self, attempt: u32, elapsed: Duration) -> Option<Duration> {
        if self.playback.is_none() {
            return (attempt < 2).then(|| Duration::from_millis(150 << attempt));
        }
        let delay = Duration::from_millis((200 << attempt.min(5)).min(4000));
        (elapsed + delay < Duration::from_secs(30)).then_some(delay)
    }

    // Interruptions and expired idle sockets must resume at the first unread byte.
    // Never surface a truncated network response to the decoder as a normal EOF.
    fn retry<T>(&mut self, mut action: impl FnMut(&mut Self) -> io::Result<T>) -> io::Result<T> {
        let mut first_failure = None;
        for attempt in 0.. {
            match action(self) {
                Ok(value) => return Ok(value),
                // A prefetch handed its live response to the player mid-read.
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(e),
                Err(err) => {
                    self.response.take();
                    if matches!(
                        err.kind(),
                        io::ErrorKind::InvalidData
                            | io::ErrorKind::InvalidInput
                            | io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::PermissionDenied
                            | io::ErrorKind::NotFound
                    ) {
                        return Err(err);
                    }
                    let elapsed = first_failure.get_or_insert_with(Instant::now).elapsed();
                    let Some(delay) = self.retry_delay(attempt, elapsed) else {
                        return Err(if err.kind() == io::ErrorKind::UnexpectedEof {
                            io::Error::other(err)
                        } else {
                            err
                        });
                    };
                    if let Some(cancel) = &self.playback {
                        let cancelled = tauri::async_runtime::block_on(async {
                            tokio::time::timeout(delay, cancel.cancelled())
                                .await
                                .is_ok()
                        });
                        if cancelled {
                            return Err(io::ErrorKind::ConnectionAborted.into());
                        }
                    } else {
                        std::thread::sleep(delay);
                    }
                }
            }
        }
        unreachable!()
    }

    fn connect(&mut self) -> io::Result<()> {
        self.response.take();
        let mut response = loop {
            let response = (self.fetch)(self.use_range.then_some(self.position))?;
            if self.use_range
                && matches!(
                    response.status,
                    StatusCode::RANGE_NOT_SATISFIABLE | StatusCode::BAD_REQUEST
                )
            {
                self.use_range = false;
                continue;
            }
            break response;
        };
        match response.status {
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(io::ErrorKind::PermissionDenied.into())
            }
            StatusCode::NOT_FOUND => return Err(io::ErrorKind::NotFound.into()),
            status if status.is_client_error() && !matches!(status.as_u16(), 408 | 425 | 429) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("音频请求失败 ({status})"),
                ));
            }
            status => return Err(io::Error::other(format!("音频请求失败 ({status})"))),
        }
        self.response_end = None;
        if response.status == StatusCode::PARTIAL_CONTENT {
            let (range, total) = response
                .range
                .as_deref()
                .and_then(|s| s.strip_prefix("bytes "))
                .and_then(|s| s.split_once('/'))
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "missing Content-Range")
                })?;
            let first = range
                .split_once('-')
                .and_then(|(n, _)| n.parse::<u64>().ok());
            if first != Some(self.position) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "unexpected audio range",
                ));
            }
            self.response_end = range
                .split_once('-')
                .and_then(|(_, end)| end.parse::<u64>().ok())
                .and_then(|end| end.checked_add(1));
            let length = total.parse().ok().or(self.length);
            if self.response_end.is_none_or(|end| {
                end <= self.position
                    || length.is_some_and(|len| end > len)
                    || response.length.is_some_and(|n| n != end - self.position)
            }) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.set_length(length)?;
        } else {
            if response.length == Some(0) {
                return Err(io::Error::other("音频响应为空"));
            }
            self.set_length(response.length)?;
            // Some WebDAV servers ignore Range. Discard the prefix with bounded memory.
            if self.position > 0 {
                // A 200 for bytes=0- alone doesn't rule out nonzero ranges.
                self.use_range = false;
                let skipped = io::copy(
                    &mut (&mut response.body).take(self.position),
                    &mut io::sink(),
                )?;
                if skipped != self.position {
                    return Err(io::Error::other("音频数据提前中断"));
                }
            }
        }
        self.stream_position = self.position;
        self.response = Some(response.body);
        Ok(())
    }

    fn set_length(&mut self, length: Option<u64>) -> io::Result<()> {
        if let Some(len) = length {
            if self.position > 0 && self.length.is_some_and(|previous| previous != len) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "远程音频大小已变化",
                ));
            }
            self.length = Some(len);
        }
        Ok(())
    }
}

impl Read for HttpAudio {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.length.is_some_and(|len| self.position >= len) {
            return Ok(0);
        }
        let n = self.retry(|s| {
            if s.response_end.is_some_and(|end| s.stream_position >= end) {
                s.response = None;
            }
            if s.position > s.stream_position
                && (s.response_end.is_none() || s.position - s.stream_position <= 64 * 1024)
                && s.response_end.is_none_or(|end| s.position < end)
            {
                if let Some(response) = s.response.as_mut() {
                    let gap = s.position - s.stream_position;
                    if io::copy(&mut response.take(gap), &mut io::sink())? == gap {
                        s.stream_position = s.position;
                    }
                }
            }
            if s.position != s.stream_position || s.response.is_none() {
                s.connect()?;
            }
            let limit = s.response_end.or(s.length).map_or(buf.len(), |end| {
                end.saturating_sub(s.position).min(buf.len() as u64) as usize
            });
            let n = s.response.as_mut().unwrap().read(&mut buf[..limit])?;
            if n == 0
                && (s.position == 0
                    || s.length
                        .or(s.response_end)
                        .is_some_and(|len| s.position < len))
            {
                return Err(io::Error::other("音频数据提前中断"));
            }
            Ok(n)
        })?;
        self.position += n as u64;
        self.stream_position = self.position;
        Ok(n)
    }
}

impl Seek for HttpAudio {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.position = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(d) => self.position.checked_add_signed(d),
            SeekFrom::End(d) => self
                .length
                .ok_or(io::ErrorKind::Unsupported)?
                .checked_add_signed(d),
        }
        .ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn playback_does_not_retry_permanent_errors_or_splice_incompatible_ranges() {
        for (status, range, expected) in [
            (
                StatusCode::UNAUTHORIZED,
                "",
                io::ErrorKind::PermissionDenied,
            ),
            (StatusCode::NOT_FOUND, "", io::ErrorKind::NotFound),
            (
                StatusCode::PARTIAL_CONTENT,
                "bytes 0-7/8",
                io::ErrorKind::InvalidData,
            ),
            (
                StatusCode::PARTIAL_CONTENT,
                "bytes 4-7/9",
                io::ErrorKind::InvalidData,
            ),
            (
                StatusCode::PARTIAL_CONTENT,
                "bytes 4-8/8",
                io::ErrorKind::InvalidData,
            ),
        ] {
            let attempts = Arc::new(AtomicUsize::new(0));
            let count = attempts.clone();
            let result =
                HttpAudio::from_source(Some(8), 4, Some(CancellationToken::new()), move |_| {
                    assert_eq!(count.fetch_add(1, Ordering::Relaxed), 0);
                    Ok(AudioResponse {
                        status,
                        length: None,
                        range: Some(range.into()),
                        body: Box::new(io::empty()),
                    })
                });
            assert_eq!(result.err().unwrap().kind(), expected);
            assert_eq!(attempts.load(Ordering::Relaxed), 1);
        }
    }

    #[test]
    fn retry_window_is_bounded_and_only_extended_for_active_playback() {
        let mut stream = HttpAudio::from_source(Some(8), 0, None, |_| {
            Ok(AudioResponse {
                status: StatusCode::OK,
                length: Some(8),
                range: None,
                body: Box::new(io::empty()),
            })
        })
        .unwrap();
        assert_eq!(stream.retry_delay(2, Duration::ZERO), None);
        stream.enable_playback_recovery(CancellationToken::new());
        assert_eq!(
            stream.retry_delay(2, Duration::from_secs(8)),
            Some(Duration::from_millis(800))
        );
        assert_eq!(
            stream.retry_delay(9, Duration::from_secs(18)),
            Some(Duration::from_secs(4))
        );
        assert_eq!(stream.retry_delay(9, Duration::from_secs(29)), None);
    }
}
