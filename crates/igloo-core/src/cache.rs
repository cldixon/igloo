//! The local cache: everything is stored under its hash, so nothing in it can be stale.
//!
//! ```text
//! <root>/{public,private}/{blobs,manifests}/<aa>/<sha256>
//! <root>/{public,private}/outboards/<aa>/<blake3>
//! ```
//!
//! Data of private datasets is only ever written under `private`, which
//! [`Cache::clear_private`] removes. Files appear whole, through a rename, so any number of
//! processes can share one cache.

use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use tempfile::NamedTempFile;

use crate::error::Result;
use crate::hash::{Blake3, Sha256};

/// Which half of the cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Visibility {
    Public,
    Private,
}

impl Visibility {
    pub(crate) fn directory(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Private => "private",
        }
    }
}

/// What is stored, and the hash it is stored under.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CacheKey {
    Blob(Sha256),
    Manifest(Sha256),
    /// Under the hash of the file it belongs to.
    Outboard(Blake3),
}

/// Space used, in bytes and files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CacheUsage {
    pub public_bytes: u64,
    pub public_files: u64,
    pub private_bytes: u64,
    pub private_files: u64,
}

/// A cache directory. Nothing is created until something is stored.
#[derive(Debug, Clone)]
pub struct Cache {
    root: PathBuf,
}

impl Cache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// `IGLOO_CACHE_DIR`, or `igloo` in the platform's cache directory.
    pub fn default_dir() -> PathBuf {
        match std::env::var_os("IGLOO_CACHE_DIR").filter(|dir| !dir.is_empty()) {
            Some(dir) => dir.into(),
            None => dirs::cache_dir()
                .unwrap_or_else(std::env::temp_dir)
                .join("igloo"),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Where an entry is or would be.
    pub fn path(&self, visibility: Visibility, key: &CacheKey) -> PathBuf {
        let (kind, hash) = match key {
            CacheKey::Blob(hash) => ("blobs", hash.to_string()),
            CacheKey::Manifest(hash) => ("manifests", hash.to_string()),
            CacheKey::Outboard(hash) => ("outboards", hash.to_string()),
        };
        self.root
            .join(visibility.directory())
            .join(kind)
            .join(&hash[..2])
            .join(hash)
    }

    /// Open an entry if it exists with the expected size. Entries were verified when stored.
    pub fn open(&self, visibility: Visibility, key: &CacheKey, size: u64) -> Option<fs::File> {
        let file = fs::File::open(self.path(visibility, key)).ok()?;
        (file.metadata().ok()?.len() == size).then_some(file)
    }

    /// Read a small entry whole.
    pub fn read(&self, visibility: Visibility, key: &CacheKey) -> Option<Vec<u8>> {
        fs::read(self.path(visibility, key)).ok()
    }

    /// Store verified bytes.
    pub fn store(&self, visibility: Visibility, key: &CacheKey, bytes: &[u8]) -> Result<PathBuf> {
        let mut file = self.temporary(visibility)?;
        file.write_all(bytes)?;
        self.commit(file, visibility, key)
    }

    /// A temporary file inside the cache, to fill, verify and then [`commit`](Self::commit).
    pub fn temporary(&self, visibility: Visibility) -> io::Result<NamedTempFile> {
        let dir = self.root.join(visibility.directory()).join("tmp");
        fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        if visibility == Visibility::Private {
            use std::os::unix::fs::PermissionsExt;
            let private = self.root.join(visibility.directory());
            fs::set_permissions(private, fs::Permissions::from_mode(0o700))?;
        }
        NamedTempFile::new_in(dir)
    }

    /// Move a file whose bytes have been verified into place.
    pub fn commit(
        &self,
        file: NamedTempFile,
        visibility: Visibility,
        key: &CacheKey,
    ) -> Result<PathBuf> {
        let path = self.path(visibility, key);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        match file.persist(&path) {
            Ok(_) => Ok(path),
            // Windows refuses to replace a file someone has open. The same hash is the same bytes.
            Err(_) if path.exists() => Ok(path),
            Err(e) => Err(e.error.into()),
        }
    }

    /// Remove everything that came from private datasets.
    pub fn clear_private(&self) -> Result<()> {
        self.clear(Visibility::Private)
    }

    /// Remove everything. Leaves other files in the root alone.
    pub fn clear_all(&self) -> Result<()> {
        self.clear(Visibility::Public)?;
        self.clear(Visibility::Private)
    }

    fn clear(&self, visibility: Visibility) -> Result<()> {
        // Rename first: it is atomic, so another process storing files meanwhile starts a new
        // directory instead of making the removal fail halfway.
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let trash = format!(
            ".trash-{}-{}-{now}",
            visibility.directory(),
            std::process::id()
        );
        ignore_missing(fs::rename(
            self.root.join(visibility.directory()),
            self.root.join(trash),
        ))?;
        // Also sweeps up after a clear that was interrupted.
        let prefix = format!(".trash-{}-", visibility.directory());
        let Some(entries) = ignore_missing(fs::read_dir(&self.root))? else {
            return Ok(());
        };
        for entry in entries {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                remove_dir(&entry.path())?;
            }
        }
        Ok(())
    }

    /// Add up what is stored, including unfinished downloads.
    pub fn usage(&self) -> Result<CacheUsage> {
        let (public_bytes, public_files) = usage(&self.root.join("public"))?;
        let (private_bytes, private_files) = usage(&self.root.join("private"))?;
        Ok(CacheUsage {
            public_bytes,
            public_files,
            private_bytes,
            private_files,
        })
    }
}

/// Remove a renamed directory. A writer that had looked it up just before the rename may still add
/// one last file while we are removing, so try again when it turns out not to be empty.
fn remove_dir(path: &Path) -> io::Result<()> {
    for _ in 0..20 {
        match ignore_missing(fs::remove_dir_all(path)) {
            Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            result => return result.map(drop),
        }
    }
    ignore_missing(fs::remove_dir_all(path)).map(drop)
}

/// Another process may remove things while we look.
fn ignore_missing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn usage(dir: &Path) -> io::Result<(u64, u64)> {
    let (mut bytes, mut files) = (0, 0);
    let Some(entries) = ignore_missing(fs::read_dir(dir))? else {
        return Ok((0, 0));
    };
    for entry in entries {
        let entry = entry?;
        let Some(meta) = ignore_missing(entry.metadata())? else {
            continue;
        };
        if meta.is_dir() {
            let (b, f) = usage(&entry.path())?;
            (bytes, files) = (bytes + b, files + f);
        } else {
            (bytes, files) = (bytes + meta.len(), files + 1);
        }
    }
    Ok((bytes, files))
}

#[cfg(test)]
mod tests {
    use super::*;
    use Visibility::{Private, Public};

    #[test]
    fn stores_and_clears() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("keep.txt"), "not ours").unwrap();
        let cache = Cache::new(dir.path());
        assert_eq!(cache.usage().unwrap(), CacheUsage::default());
        cache.clear_all().unwrap();

        let key = CacheKey::Blob(Sha256::of(b"hello"));
        assert!(cache.open(Public, &key, 5).is_none());
        cache.store(Public, &key, b"hello").unwrap();
        cache.store(Private, &key, b"hello").unwrap();
        cache
            .store(
                Private,
                &CacheKey::Outboard(Blake3::from_bytes([1; 32])),
                b"xy",
            )
            .unwrap();
        assert!(cache.open(Public, &key, 5).is_some());
        assert!(
            cache.open(Public, &key, 6).is_none(),
            "a wrong size is not a hit"
        );
        assert_eq!(
            cache.usage().unwrap(),
            CacheUsage {
                public_bytes: 5,
                public_files: 1,
                private_bytes: 7,
                private_files: 2
            }
        );

        cache.clear_private().unwrap();
        assert_eq!(cache.usage().unwrap().private_files, 0);
        assert_eq!(cache.read(Public, &key).unwrap(), b"hello");
        cache.clear_all().unwrap();
        assert!(cache.read(Public, &key).is_none());
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            1,
            "only keep.txt is left"
        );
    }

    #[test]
    fn concurrent_writers_and_clears() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::new(dir.path());
        let key = CacheKey::Blob(Sha256::of(b"same"));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..50 {
                        // Losing a race with a clear is fine; a partial file is not.
                        let _ = cache.store(Public, &key, b"same");
                        assert!(
                            cache
                                .read(Public, &key)
                                .is_none_or(|bytes| bytes == b"same")
                        );
                    }
                });
            }
            scope.spawn(|| (0..20).for_each(|_| cache.clear_all().unwrap()));
        });
    }
}
