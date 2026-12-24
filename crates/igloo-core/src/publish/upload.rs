//! Sending objects to a bucket through signed links.

use std::{
    fs, io,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bytes::{Bytes, BytesMut};
use futures::{StreamExt, TryStreamExt, stream};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::Semaphore;
use url::Url;

use super::planning::Stamp;
use super::{
    CompleteUpload, CompletedPart, InstanceClient, MAX_PARTS_PER_REQUEST, MultipartUpload,
    UploadObject, UploadTarget,
};
use crate::error::{Error, Result};
use crate::hash::{Sha256, blocking};
use crate::name::Slug;
use crate::private_file::write_private;
use crate::progress::Progress;

/// Objects asked about in one request. Links expire, so do not collect too many.
const BATCH: usize = 100;
/// PUTs at once.
const PARALLEL: usize = 6;
const CHUNK: usize = 256 * 1024;

#[derive(Clone)]
pub(super) enum Source {
    Memory(Bytes),
    File { path: PathBuf, stamp: Stamp },
}

pub(super) struct Upload {
    pub object: UploadObject,
    pub source: Source,
}

/// Split into requests: at most [`BATCH`] objects, and no more parts than an instance answers for.
fn batches<T>(items: &[T], parts: impl Fn(&T) -> u64) -> Vec<&[T]> {
    let mut batches = Vec::new();
    let (mut start, mut total) = (0, 0);
    for (i, item) in items.iter().enumerate() {
        let more = parts(item);
        if i > start && (i - start == BATCH || total + more > MAX_PARTS_PER_REQUEST) {
            batches.push(&items[start..i]);
            (start, total) = (i, 0);
        }
        total += more;
    }
    if start < items.len() {
        batches.push(&items[start..]);
    }
    batches
}

pub(super) struct Uploader<'a> {
    pub instance: &'a InstanceClient,
    pub dataset: &'a Slug,
    pub progress: Arc<dyn Progress>,
    slots: Semaphore,
}

/// An unfinished multipart upload, kept between runs. Its links are secrets until they expire.
#[derive(Serialize, Deserialize)]
struct Saved {
    key: String,
    size: u64,
    upload: MultipartUpload,
    done: Vec<CompletedPart>,
}

impl<'a> Uploader<'a> {
    pub fn new(
        instance: &'a InstanceClient,
        dataset: &'a Slug,
        progress: Arc<dyn Progress>,
    ) -> Self {
        Self {
            instance,
            dataset,
            progress,
            slots: Semaphore::new(PARALLEL),
        }
    }

    /// Upload whatever the bucket does not have yet. Returns the bytes sent.
    pub async fn upload(&self, uploads: Vec<Upload>) -> Result<u64> {
        let mut sent = 0;
        for batch in batches(&uploads, |upload| upload.object.parts()) {
            // Continue what an earlier run left unfinished, while its links still work.
            let mut rest = Vec::with_capacity(batch.len());
            for upload in batch {
                match self.resume(upload).await? {
                    true => sent += upload.object.size(),
                    false => rest.push(upload),
                }
            }
            if rest.is_empty() {
                continue;
            }
            let targets = self.targets(&rest).await?;
            let sends = rest
                .into_iter()
                .zip(targets)
                .map(|(upload, target)| self.send(upload, target));
            let sizes: Vec<u64> = stream::iter(sends.collect::<Vec<_>>())
                .buffer_unordered(PARALLEL)
                .try_collect()
                .await?;
            sent += sizes.iter().sum::<u64>();
        }
        Ok(sent)
    }

    async fn targets(&self, uploads: &[&Upload]) -> Result<Vec<UploadTarget>> {
        let objects = uploads.iter().map(|u| u.object.clone()).collect();
        self.instance.uploads(self.dataset, objects).await
    }

    async fn fresh(&self, upload: &Upload) -> Result<UploadTarget> {
        let mut targets = self.targets(&[upload]).await?;
        targets.pop().ok_or_else(|| self.unexpected("no answer"))
    }

    fn unexpected(&self, reason: &str) -> Error {
        Error::InvalidResponse {
            url: self.instance.origin().to_string(),
            reason: reason.into(),
        }
    }

    async fn send(&self, upload: &Upload, mut target: UploadTarget) -> Result<u64> {
        let size = upload.object.size();
        for last in [false, true] {
            if target.exists {
                self.progress.advance(size as i64);
                return Ok(0);
            }
            let result = match (&target.url, &target.upload) {
                (Some(url), None) => {
                    let url = self.instance.link(url)?;
                    self.put(&upload.source, &url, &target.headers, 0, size)
                        .await
                        .map(drop)
                }
                (None, Some(parts)) => {
                    self.multipart(upload, &target.key, parts.clone(), Vec::new())
                        .await
                }
                _ => Err(self.unexpected("an object needs either a link or parts to upload")),
            };
            match result {
                Ok(()) => return Ok(size),
                // Most likely the link expired while others were being sent. Ask again, once.
                Err(error) if !last && is_refused(&error) => {
                    self.progress
                        .note(&format!("{error}; asking for a new link"));
                    target = self.fresh(upload).await?;
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("the second try returns")
    }

    async fn put(
        &self,
        source: &Source,
        url: &Url,
        headers: &std::collections::BTreeMap<String, String>,
        start: u64,
        length: u64,
    ) -> Result<Option<String>> {
        let _slot = self.slots.acquire().await;
        let result = self
            .instance
            .http()
            .retrying(async || {
                let sent = Arc::new(AtomicI64::new(0));
                let body = body(source, start, length, self.progress.clone(), sent.clone()).await?;
                let result = self.instance.http().put(url, headers, length, body).await;
                if result.is_err() {
                    self.progress.advance(-sent.load(Ordering::Relaxed));
                }
                result
            })
            .await;
        // The bucket checks nothing about parts, and says little about why bytes were refused.
        if let Source::File { path, stamp } = source {
            let (path, stamp) = (path.clone(), *stamp);
            blocking(move || stamp.check(&path)).await?;
        }
        result
    }

    /// Send the parts that are not in `done`, then put them together.
    async fn multipart(
        &self,
        upload: &Upload,
        key: &str,
        parts: MultipartUpload,
        done: Vec<CompletedPart>,
    ) -> Result<()> {
        let size = upload.object.size();
        let count = size.div_ceil(parts.part_size.max(1));
        let numbered = parts.parts.iter().zip(1..).all(|(part, n)| part.n == n);
        if parts.part_size == 0 || parts.parts.len() as u64 != count || !numbered {
            return Err(self.unexpected("its upload parts do not add up to the file's size"));
        }
        let length = |n: u32| {
            let start = u64::from(n - 1) * parts.part_size;
            (start, parts.part_size.min(size - start))
        };
        for part in &done {
            self.progress.advance(length(part.n).1 as i64);
        }
        let state = tokio::sync::Mutex::new(Saved {
            key: key.into(),
            size,
            upload: parts.clone(),
            done,
        });
        self.save(&*state.lock().await).await;
        let missing: Vec<_> = {
            let state = state.lock().await;
            let done: Vec<_> = state.done.iter().map(|part| part.n).collect();
            let missing = parts.parts.iter().filter(|part| !done.contains(&part.n));
            missing.cloned().collect()
        };
        let sends: Vec<_> = missing
            .iter()
            .map(|part| async {
                let (start, length) = length(part.n);
                let url = self.instance.link(&part.url)?;
                let etag = self
                    .put(&upload.source, &url, &Default::default(), start, length)
                    .await?
                    .ok_or_else(|| Error::InvalidResponse {
                        url: crate::http::redact(&url),
                        reason: "the bucket did not answer with an ETag".into(),
                    })?;
                let mut state = state.lock().await;
                state.done.push(CompletedPart { n: part.n, etag });
                self.save(&state).await;
                Ok::<_, Error>(())
            })
            .collect();
        let result: Result<()> = stream::iter(sends)
            .buffer_unordered(PARALLEL)
            .try_collect()
            .await;
        let mut saved = state.into_inner();
        if let Err(error) = result {
            let undo = saved.done.iter().map(|p| length(p.n).1 as i64).sum::<i64>();
            self.progress.advance(-undo);
            if is_refused(&error) {
                self.forget(key).await;
            }
            return Err(error);
        }
        saved.done.sort_by_key(|part| part.n);
        let completed = self
            .instance
            .complete_upload(&CompleteUpload {
                dataset: self.dataset.clone(),
                key: key.into(),
                id: saved.upload.id,
                parts: saved.done,
            })
            .await;
        // Whether it worked or not, there is nothing left to continue. Keep it only if the
        // instance could not be reached.
        if !completed.as_ref().is_err_and(Error::is_transient) {
            self.forget(key).await;
        }
        completed
    }

    /// Finish an upload that an earlier run began. `false` if there is none, or it is too late.
    async fn resume(&self, upload: &Upload) -> Result<bool> {
        let (UploadObject::Blob { sha256, size }, Some(_)) =
            (&upload.object, self.instance.state_dir())
        else {
            return Ok(false);
        };
        let key = crate::manifest::blob_key(sha256);
        let Some(path) = self.state_path(&key) else {
            return Ok(false);
        };
        let saved = blocking(move || Ok(fs::read(path).ok())).await?;
        let Some(saved) = saved
            .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
            .filter(|saved| saved.key == key && saved.size == *size)
        else {
            return Ok(false);
        };
        self.progress.note("continuing an unfinished upload");
        match self.multipart(upload, &key, saved.upload, saved.done).await {
            Ok(()) => Ok(true),
            Err(error @ (Error::Verification { .. } | Error::Io(_))) => Err(error),
            Err(error) => {
                self.progress
                    .note(&format!("could not continue ({error}); starting over"));
                self.forget(&key).await;
                Ok(false)
            }
        }
    }

    fn state_path(&self, key: &str) -> Option<PathBuf> {
        let id = format!("{}\n{}\n{key}", self.instance.origin(), self.dataset);
        let name = format!("{}.json", Sha256::of(id.as_bytes()));
        Some(self.instance.state_dir()?.join(name))
    }

    /// Failing to save only means that an interrupted upload starts over.
    async fn save(&self, saved: &Saved) {
        let (Some(path), Ok(json)) = (self.state_path(&saved.key), serde_json::to_vec(saved))
        else {
            return;
        };
        if let Err(error) = blocking(move || Ok(write_private(&path, &json)?)).await {
            tracing::debug!(%error, "could not save upload state");
        }
    }

    async fn forget(&self, key: &str) {
        if let Some(path) = self.state_path(key) {
            let _ = blocking(move || Ok(fs::remove_file(path)?)).await;
        }
    }
}

/// The bucket did not accept a link: it expired, or the upload it belongs to is gone.
fn is_refused(error: &Error) -> bool {
    matches!(
        error,
        Error::Http {
            status: 400 | 401 | 403 | 404,
            ..
        }
    )
}

async fn body(
    source: &Source,
    start: u64,
    length: u64,
    progress: Arc<dyn Progress>,
    sent: Arc<AtomicI64>,
) -> Result<reqwest::Body> {
    let path = match source {
        Source::Memory(bytes) => {
            progress.advance(length as i64);
            sent.store(length as i64, Ordering::Relaxed);
            return Ok(bytes
                .slice(start as usize..(start + length) as usize)
                .into());
        }
        Source::File { path, .. } => path,
    };
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(io::SeekFrom::Start(start)).await?;
    let chunks = stream::try_unfold(file.take(length), move |mut file| {
        let (progress, sent) = (progress.clone(), sent.clone());
        async move {
            let mut chunk = BytesMut::with_capacity(CHUNK);
            let n = file.read_buf(&mut chunk).await?;
            progress.advance(n as i64);
            sent.fetch_add(n as i64, Ordering::Relaxed);
            Ok::<_, io::Error>((n > 0).then(|| (chunk.freeze(), file)))
        }
    });
    Ok(reqwest::Body::wrap_stream(chunks))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_stay_within_what_an_instance_answers() {
        let lengths = |parts: &[u64]| -> Vec<usize> {
            batches(parts, |n| *n).iter().map(|b| b.len()).collect()
        };
        assert!(lengths(&[]).is_empty());
        assert_eq!(lengths(&[1; 250]), [100, 100, 50]);
        // Six of the largest files S3 can hold are 60,000 parts.
        assert_eq!(lengths(&[10_000; 6]), [5, 1]);
        assert_eq!(lengths(&[MAX_PARTS_PER_REQUEST, 1]), [1, 1]);
    }

    #[test]
    fn counts_parts() {
        let parts = |size| {
            let sha256 = Sha256::of(b"");
            UploadObject::Blob { sha256, size }.parts()
        };
        let mib = 1024 * 1024;
        assert_eq!([parts(0), parts(64 * mib), parts(64 * mib + 1)], [1, 1, 2]);
        assert_eq!(parts(5 * 1024 * 1024 * mib), 10_000);
    }
}
