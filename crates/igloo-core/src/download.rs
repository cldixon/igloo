//! Saving files to a folder.

use std::{
    fs::{self, File},
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    time::SystemTime,
};

use futures::{FutureExt, StreamExt};

use crate::{
    dataset::RemoteFile,
    error::{Error, Result},
    name::place_below,
    progress::Progress,
    store::blocking,
};

/// Files fetched at the same time.
const AT_ONCE: usize = 4;

/// What happened to one file.
#[derive(Debug)]
pub struct Downloaded {
    /// Its path in the dataset.
    pub path: String,
    pub size: u64,
    pub outcome: Result<Outcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Saved(PathBuf),
    /// It was there already: same size, and not older than the one in the bucket.
    Unchanged(PathBuf),
}

impl Outcome {
    /// Where the file is.
    pub fn path(&self) -> &Path {
        match self {
            Self::Saved(path) | Self::Unchanged(path) => path,
        }
    }
}

impl RemoteFile {
    /// Save files below `dir`, each at its own path, a few at a time. One that fails does not stop
    /// the others. The answers are in the order of `files`.
    ///
    /// Files that are there already are skipped, and broken off downloads go on where they were.
    /// Another file at the same path is replaced, once the new one is complete.
    pub async fn download(
        files: &[Self],
        dir: &Path,
        progress: &dyn Progress,
    ) -> Result<Vec<Downloaded>> {
        fs::create_dir_all(dir).map_err(|e| Error::file(dir, e))?;
        progress.start(files.iter().map(Self::size).sum());
        let all = files
            .iter()
            .map(|file| file.save_one(dir, progress).boxed());
        let all = futures::stream::iter(all.collect::<Vec<_>>());
        let all = all.buffered(AT_ONCE).collect().await;
        progress.finish();
        Ok(all)
    }

    async fn save_one(&self, dir: &Path, progress: &dyn Progress) -> Downloaded {
        Downloaded {
            path: self.path().into(),
            size: self.size(),
            outcome: self.save(dir, progress).await,
        }
    }

    async fn save(&self, dir: &Path, progress: &dyn Progress) -> Result<Outcome> {
        let modified = self.entry().last_modified.as_deref();
        let modified = modified.and_then(|m| chrono::DateTime::parse_from_rfc3339(m).ok());
        let modified = modified.map(SystemTime::from);
        let target = place_below(dir, self.path())?;
        if is_same(&target, self.size(), modified) {
            progress.advance(self.size() as i64);
            return Ok(Outcome::Unchanged(target));
        }

        let partial = self.partial(&target);
        let (path, etag) = (partial.clone(), self.entry().etag.is_some());
        let (file, at) = blocking(move || open_partial(&path, etag)).await?;
        let at = if at > self.size() {
            file.set_len(0)?;
            0
        } else {
            at
        };
        progress.advance(at as i64);
        let mut out = tokio::fs::File::from_std(file);
        if at > 0 {
            use tokio::io::AsyncSeekExt;
            out.seek(std::io::SeekFrom::Start(at)).await?;
        }
        self.fetch(&mut out, at, progress).await?;
        let file = out.into_std().await;
        let (size, path) = (self.size(), self.path().to_owned());
        blocking(move || {
            if file.metadata()?.len() != size {
                return Err(Error::Changed(path));
            }
            if let Some(modified) = modified {
                // Only so that the next time can tell that nothing changed.
                let _ = file.set_modified(modified);
            }
            drop(file);
            fs::rename(&partial, &target).map_err(|e| Error::file(&target, e))?;
            Ok(Outcome::Saved(target))
        })
        .await
    }

    /// The name of the partial file. Another state of the file has another name, so that the two
    /// are never mixed.
    fn partial(&self, target: &Path) -> PathBuf {
        let mut hash = DefaultHasher::new();
        let entry = self.entry();
        (&entry.path, entry.size, &entry.etag).hash(&mut hash);
        target.with_file_name(format!(".igloo-{:016x}.part", hash.finish()))
    }
}

fn is_same(target: &Path, size: u64, modified: Option<SystemTime>) -> bool {
    let Ok(found) = fs::symlink_metadata(target) else {
        return false;
    };
    let new_enough = match (found.modified(), modified) {
        (Ok(ours), Some(theirs)) => ours >= theirs,
        _ => true,
    };
    found.is_file() && found.len() == size && new_enough
}

/// Open the partial file for this process only, and say how much of it is there. Without a way to
/// tell whether the rest still belongs to it, start over.
fn open_partial(path: &Path, resume: bool) -> Result<(File, u64)> {
    let failed = |e| Error::file(path, e);
    let options = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path);
    let file = options.map_err(failed)?;
    if file.try_lock().is_err() {
        return Err(Error::Unsupported(format!(
            "another igloo is downloading to {} right now",
            path.parent().unwrap_or(path).display()
        )));
    }
    if !resume {
        file.set_len(0).map_err(failed)?;
    }
    let size = file.metadata().map_err(failed)?.len();
    Ok((file, size))
}
