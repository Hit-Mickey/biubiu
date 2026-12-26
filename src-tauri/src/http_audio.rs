use std::io::{self, Read, Seek, SeekFrom};
use std::time::Duration;

use parking_lot::Mutex;
use reqwest::blocking::{Client, Response};
use reqwest::header::{HeaderMap, ACCEPT_ENCODING, CONTENT_RANGE, RANGE};
use reqwest::StatusCode;
use symphonia::core::io::MediaSource;

/// Keeps the current HTTP response open. Symphonia provides the read-ahead buffer.
pub struct HttpAudio {
    client: Client,
    url: String,
    headers: HeaderMap,
    response: Mutex<Option<Response>>,
    position: u64,
    stream_position: u64,
    length: Option<u64>,
    use_range: bool,
}

impl HttpAudio {
    pub fn open(client: Client, url: String, headers: HeaderMap) -> io::Result<Self> {
        Self::open_sized(client, url, headers, None)
    }

    pub fn open_sized(
        client: Client,
        url: String,
        headers: HeaderMap,
        length: Option<u64>,
    ) -> io::Result<Self> {
        let mut reader = Self {
            client,
            url,
            headers,
            response: Mutex::new(None),
            position: 0,
            stream_position: 0,
            length: length.filter(|n| *n > 0),
            use_range: true,
        };
        reader.retry(|s| s.connect())?;
        Ok(reader)
    }

    // Interruptions and expired idle sockets must resume at the first unread byte.
    // Never surface a truncated network response to the decoder as a normal EOF.
    fn retry<T>(&mut self, mut action: impl FnMut(&mut Self) -> io::Result<T>) -> io::Result<T> {
        for attempt in 0..=2 {
            match action(self) {
                Ok(value) => return Ok(value),
                Err(err) => {
                    self.response.get_mut().take();
                    if attempt == 2
                        || matches!(
                            err.kind(),
                            io::ErrorKind::InvalidData
                                | io::ErrorKind::PermissionDenied
                                | io::ErrorKind::NotFound
                        )
                    {
                        return Err(if err.kind() == io::ErrorKind::UnexpectedEof {
                            io::Error::other(err)
                        } else {
                            err
                        });
                    }
                    std::thread::sleep(Duration::from_millis(150 << attempt));
                }
            }
        }
        unreachable!()
    }

    fn connect(&mut self) -> io::Result<()> {
        self.response.get_mut().take();
        let mut response = loop {
            let mut request = self
                .client
                .get(&self.url)
                .headers(self.headers.clone())
                .header(ACCEPT_ENCODING, "identity");
            if self.use_range {
                request = request.header(RANGE, format!("bytes={}-", self.position));
            }
            let response = request
                .send()
                .map_err(|e| io::Error::other(e.without_url()))?;
            if self.use_range
                && matches!(
                    response.status(),
                    StatusCode::RANGE_NOT_SATISFIABLE | StatusCode::BAD_REQUEST
                )
            {
                self.use_range = false;
                continue;
            }
            break response;
        };
        match response.status() {
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(io::ErrorKind::PermissionDenied.into())
            }
            StatusCode::NOT_FOUND => return Err(io::ErrorKind::NotFound.into()),
            status => return Err(io::Error::other(format!("音频请求失败 ({status})"))),
        }
        if response.status() == StatusCode::PARTIAL_CONTENT {
            let (range, total) = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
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
            self.length = total.parse().ok().or(self.length);
        } else {
            if response.content_length() == Some(0) {
                return Err(io::Error::other("音频响应为空"));
            }
            self.length = response.content_length().or(self.length);
            // Some WebDAV servers ignore Range. Discard the prefix with bounded memory.
            if self.position > 0 {
                let skipped = io::copy(&mut (&mut response).take(self.position), &mut io::sink())?;
                if skipped != self.position {
                    return Err(io::Error::other("音频数据提前中断"));
                }
            }
        }
        self.stream_position = self.position;
        *self.response.get_mut() = Some(response);
        Ok(())
    }
}

impl Read for HttpAudio {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.length.is_some_and(|len| self.position >= len) {
            return Ok(0);
        }
        let n = self.retry(|s| {
            if s.position != s.stream_position || s.response.get_mut().is_none() {
                s.connect()?;
            }
            let n = s.response.get_mut().as_mut().unwrap().read(buf)?;
            if n == 0 && (s.position == 0 || s.length.is_some_and(|len| s.position < len)) {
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

impl MediaSource for HttpAudio {
    fn is_seekable(&self) -> bool {
        self.length.is_some()
    }
    fn byte_len(&self) -> Option<u64> {
        self.length
    }
}
