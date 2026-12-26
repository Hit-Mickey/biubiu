use parking_lot::Mutex;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MAX_CACHE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
pub struct WebDavCache {
    dir: PathBuf,
    generation: Arc<Mutex<u64>>,
}

impl WebDavCache {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join("webdav-cache"),
            generation: Default::default(),
        }
    }

    pub fn entry_path(&self, version: &str) -> Option<PathBuf> {
        if version.is_empty() || !version.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        Some(self.dir.join(version))
    }

    pub fn get_cached_file(&self, version: &str) -> Option<PathBuf> {
        let p = self.entry_path(version)?;
        if p.is_file() {
            Some(p)
        } else {
            None
        }
    }

    pub fn complete_audio(&self, version: &str, expected: Option<u64>) -> Option<PathBuf> {
        let path = self.get_cached_file(version)?;
        let size = path.metadata().ok()?.len();
        (size > 0 && expected.filter(|n| *n > 0).is_none_or(|n| n == size)).then_some(path)
    }

    pub(super) fn start_audio(&self, version: &str, size: u64) -> Option<AudioWriter> {
        if size == 0 || size > MAX_CACHE_BYTES {
            return None;
        }
        let target = self.entry_path(version)?;
        let generation = *self.generation.lock();
        std::fs::create_dir_all(&self.dir).ok()?;
        Some(AudioWriter {
            file: tempfile::NamedTempFile::new_in(&self.dir).ok()?,
            target,
            cache: self.clone(),
            generation,
            size,
            ranges: Vec::new(),
        })
    }

    pub(super) fn invalidate_writers(&self) {
        *self.generation.lock() += 1;
    }

    pub fn write_cached_bytes(&self, version: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        let target = self
            .entry_path(version)
            .ok_or_else(|| "invalid cache version".to_string())?;
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = self
            .dir
            .join(format!("{version}.{}.part", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        if target.exists() {
            let _ = std::fs::remove_file(&target);
        }
        std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
        self.prune();
        Ok(target)
    }

    pub fn clear(&self) -> Result<(), String> {
        let mut generation = self.generation.lock();
        *generation += 1;
        if self.dir.is_dir() {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
        Ok(())
    }

    pub fn prune(&self) {
        let Ok(rd) = std::fs::read_dir(&self.dir) else {
            return;
        };
        let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
        let mut total: u64 = 0;
        for entry in rd.flatten() {
            let path = entry.path();
            if self
                .entry_path(&entry.file_name().to_string_lossy())
                .is_none()
            {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    let size = meta.len();
                    let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    total += size;
                    files.push((path, size, mtime));
                }
            }
        }
        if total <= MAX_CACHE_BYTES {
            return;
        }
        files.sort_by_key(|(_, _, mtime)| *mtime);
        for (path, size, _) in files {
            if total <= MAX_CACHE_BYTES {
                break;
            }
            if std::fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(size);
            }
        }
    }
}

// A seek may leave holes. Publish the file only once every byte has actually
// been received. Dropping a partial writer discards its temporary file.
pub(super) struct AudioWriter {
    file: tempfile::NamedTempFile,
    target: PathBuf,
    cache: WebDavCache,
    generation: u64,
    size: u64,
    ranges: Vec<(u64, u64)>,
}

impl AudioWriter {
    pub(super) fn read_at(&mut self, pos: u64, out: &mut [u8]) -> io::Result<usize> {
        let Some(&(_, end)) = self.ranges.iter().find(|&&(a, b)| a <= pos && pos < b) else {
            return Ok(0);
        };
        let n = out.len().min((end - pos) as usize);
        self.file.seek(SeekFrom::Start(pos))?;
        self.file.read(&mut out[..n])
    }

    pub(super) fn append(mut self, mut start: u64, bytes: &[u8]) -> Option<Self> {
        let mut end = start.checked_add(bytes.len() as u64)?;
        if end > self.size || *self.cache.generation.lock() != self.generation {
            return None;
        }
        if self.file.stream_position().ok()? != start {
            self.file.seek(SeekFrom::Start(start)).ok()?;
        }
        self.file.write_all(bytes).ok()?;
        self.ranges.retain(|&(a, b)| {
            if a > end || b < start {
                return true;
            }
            start = a.min(start);
            end = b.max(end);
            false
        });
        if start != 0 || end != self.size {
            // Abandon caching rather than growing an unbounded map during scrubbing.
            if self.ranges.len() >= 64 {
                return None;
            }
            self.ranges.push((start, end));
            return Some(self);
        }
        self.file.flush().ok()?;
        let generation = self.cache.generation.lock();
        if *generation == self.generation {
            self.file.persist(&self.target).ok()?;
            self.cache.prune();
        }
        None
    }
}
