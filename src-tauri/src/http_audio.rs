use std::io::{self, Read, Seek, SeekFrom};
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, ACCEPT_ENCODING, CONTENT_RANGE, RANGE};
use reqwest::StatusCode;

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
        Self::from_source(length, 0, move |start| {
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
        };
        reader.retry(|s| s.connect())?;
        Ok(reader)
    }

    pub(crate) fn close_response(&mut self) {
        self.response = None;
    }

    // Interruptions and expired idle sockets must resume at the first unread byte.
    // Never surface a truncated network response to the decoder as a normal EOF.
    fn retry<T>(&mut self, mut action: impl FnMut(&mut Self) -> io::Result<T>) -> io::Result<T> {
        for attempt in 0..=2 {
            match action(self) {
                Ok(value) => return Ok(value),
                // A prefetch handed its live response to the player mid-read.
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(e),
                Err(err) => {
                    self.response.take();
                    if attempt == 2
                        || matches!(
                            err.kind(),
                            io::ErrorKind::InvalidData
                                | io::ErrorKind::ConnectionAborted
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
            if self.response_end.is_none_or(|end| end <= self.position) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.length = total.parse().ok().or(self.length);
        } else {
            if response.length == Some(0) {
                return Err(io::Error::other("音频响应为空"));
            }
            self.length = response.length.or(self.length);
            self.use_range = false;
            // Some WebDAV servers ignore Range. Discard the prefix with bounded memory.
            if self.position > 0 {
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
                && (!s.use_range || s.position - s.stream_position <= 64 * 1024)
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
            let n = s.response.as_mut().unwrap().read(buf)?;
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
