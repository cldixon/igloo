//! Adding files to a dataset: signed links from the instance, and the bytes straight to the bucket.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use futures::{FutureExt, StreamExt, TryStreamExt};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use url::Url;

use crate::{
    api::{CompleteUpload, Multipart, Part, RequestUploads, UploadFile, UploadTarget},
    client::Instance,
    error::{Error, Result},
    http::unexpected,
    name::check_path,
    progress::Progress,
};

/// Files, and parts of one file, sent at the same time.
const FILES_AT_ONCE: usize = 4;
const PARTS_AT_ONCE: usize = 4;
/// The most files links are asked for at once.
const LINKS: usize = 1000;

/// A file on this computer, and its path in the dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upload {
    pub from: PathBuf,
    pub path: String,
    pub size: u64,
}

/// The files to upload for some arguments: files as they are, and folders with everything in them
/// except hidden files. `to` is a folder in the dataset, or empty.
pub fn collect_files(arguments: &[PathBuf], to: &str) -> Result<Vec<Upload>> {
    let to = to.trim_matches('/');
    let mut found = Vec::new();
    for argument in arguments {
        // So that `.` and `..` have a name too.
        let full = argument
            .canonicalize()
            .map_err(|e| Error::file(argument, e))?;
        let name = full.file_name().unwrap_or_default();
        // A link's own name, not that of what it points to.
        let name = argument.file_name().unwrap_or(name);
        let name = name.to_str().ok_or_else(|| not_text(argument))?;
        let path = if to.is_empty() {
            name.to_owned()
        } else {
            format!("{to}/{name}")
        };
        walk(argument, path, &mut found)?;
    }
    let mut seen = HashSet::new();
    for file in &found {
        check_path(&file.path)?;
        if !seen.insert(&file.path) {
            return Err(Error::Unsupported(format!(
                "two files would both become {}",
                file.path
            )));
        }
    }
    Ok(found)
}

fn not_text(path: &Path) -> Error {
    Error::InvalidName(format!("{} has a name that is not text", path.display()))
}

fn walk(from: &Path, path: String, found: &mut Vec<Upload>) -> Result<()> {
    let about = std::fs::metadata(from).map_err(|e| Error::file(from, e))?;
    if !about.is_dir() {
        found.push(Upload {
            from: from.into(),
            path,
            size: about.len(),
        });
        return Ok(());
    }
    let entries = std::fs::read_dir(from).map_err(|e| Error::file(from, e))?;
    let mut entries = entries.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name();
        let name = name.to_str().ok_or_else(|| not_text(&entry.path()))?;
        // Links below a folder could lead anywhere, even in circles.
        if !name.starts_with('.') && !entry.file_type()?.is_symlink() {
            walk(&entry.path(), format!("{path}/{name}"), found)?;
        }
    }
    Ok(())
}

impl Instance {
    /// Upload files into a dataset. Without `overwrite`, nothing is sent if one of them exists.
    pub async fn upload(
        &self,
        slug: &str,
        files: &[Upload],
        overwrite: bool,
        progress: &dyn Progress,
    ) -> Result<()> {
        progress.start(files.iter().map(|file| file.size).sum());
        for files in files.chunks(LINKS) {
            let links = self.links(slug, files, overwrite).await?;
            let sending = files.iter().zip(links).map(|(file, link)| {
                self.upload_one(slug, file, link, overwrite, progress)
                    .boxed()
            });
            // The first failure stops the rest: it is likely to be theirs too.
            futures::stream::iter(sending.collect::<Vec<_>>())
                .buffer_unordered(FILES_AT_ONCE)
                .try_collect::<()>()
                .await?;
        }
        progress.finish();
        Ok(())
    }

    async fn links(
        &self,
        slug: &str,
        files: &[Upload],
        overwrite: bool,
    ) -> Result<Vec<UploadTarget>> {
        let wanted = files.iter().map(|file| UploadFile {
            path: file.path.clone(),
            size: file.size,
        });
        let request = RequestUploads {
            files: wanted.collect(),
            overwrite,
        };
        let answer = self.request_uploads(slug, &request).await;
        let mut links = answer.map_err(explain)?.uploads;
        let ours = files.iter().map(|file| {
            let at = links.iter().position(|link| link.path == file.path);
            let missing = || unexpected(&self.page("", ""), "it left out a file to upload");
            at.map(|at| links.swap_remove(at)).ok_or_else(missing)
        });
        ours.collect()
    }

    async fn upload_one(
        &self,
        slug: &str,
        file: &Upload,
        link: UploadTarget,
        overwrite: bool,
        progress: &dyn Progress,
    ) -> Result<()> {
        match self.send_file(slug, file, &link, progress).await {
            // Links run out while other files are sent, so try once more with a new one.
            Err(Error::Bucket {
                status: 400 | 403, ..
            }) => {
                let file = std::slice::from_ref(file);
                let links = self.links(slug, file, overwrite).await?;
                self.send_file(slug, &file[0], &links[0], progress).await
            }
            result => result,
        }
    }

    async fn send_file(
        &self,
        slug: &str,
        file: &Upload,
        link: &UploadTarget,
        progress: &dyn Progress,
    ) -> Result<()> {
        match (&link.url, &link.multipart) {
            (Some(url), _) => {
                self.send_part(file, 0, file.size, url, progress).await?;
                Ok(())
            }
            (None, Some(parts)) => self.send_parts(slug, file, parts, progress).await,
            (None, None) => Err(unexpected(&self.page("", ""), "it gave no upload link")),
        }
    }

    async fn send_parts(
        &self,
        slug: &str,
        file: &Upload,
        upload: &Multipart,
        progress: &dyn Progress,
    ) -> Result<()> {
        let size = upload.part_size.max(1);
        if upload.parts.len() as u64 != file.size.div_ceil(size) {
            return Err(unexpected(&self.page("", ""), "the parts do not add up"));
        }
        let sending = upload.parts.iter().map(|part| {
            async move {
                let start = u64::from(part.n.saturating_sub(1)) * size;
                let length = size.min(file.size.saturating_sub(start));
                let sent = self.send_part(file, start, length, &part.url, progress);
                let etag = sent.await?.ok_or_else(|| {
                    Error::Unsupported("the bucket did not confirm part of an upload".into())
                })?;
                Ok::<_, Error>(Part { n: part.n, etag })
            }
            .boxed()
        });
        let parts = futures::stream::iter(sending.collect::<Vec<_>>())
            .buffer_unordered(PARTS_AT_ONCE)
            .try_collect::<Vec<_>>();
        let mut parts = parts.await?;
        parts.sort_by_key(|part| part.n);
        let done = CompleteUpload {
            path: file.path.clone(),
            id: upload.id.clone(),
            parts,
        };
        self.complete_upload(slug, &done).await
    }

    /// PUT part of a file, or all of it, and try again when that could help. Returns the ETag.
    async fn send_part(
        &self,
        file: &Upload,
        start: u64,
        length: u64,
        url: &str,
        progress: &dyn Progress,
    ) -> Result<Option<String>> {
        // Not quoted, because it is signed.
        let url = Url::parse(url)
            .map_err(|_| unexpected(&self.page("", ""), "it gave a broken upload link"))?;
        let mut failures = 0;
        loop {
            let attempt = async {
                let mut from = tokio::fs::File::open(&file.from)
                    .await
                    .map_err(|e| Error::file(&file.from, e))?;
                if from.metadata().await?.len() != file.size {
                    return Err(Error::Changed(file.from.display().to_string()));
                }
                from.seek(std::io::SeekFrom::Start(start)).await?;
                let chunks = futures::stream::try_unfold(from.take(length), async |mut from| {
                    let mut chunk = bytes::BytesMut::with_capacity(256 * 1024);
                    let read = from.read_buf(&mut chunk).await?;
                    Ok::<_, std::io::Error>((read > 0).then(|| (chunk.freeze(), from)))
                });
                let body = reqwest::Body::wrap_stream(chunks);
                self.http.put(&url, length, body).await
            };
            match attempt.await {
                Ok(etag) => {
                    progress.advance(length as i64);
                    return Ok(etag);
                }
                Err(error) => {
                    failures += 1;
                    self.http.pause(error, failures).await?;
                }
            }
        }
    }
}

/// Say what to do about the refusals that are likely.
fn explain(mut error: Error) -> Error {
    if let Error::Api { code, hint, .. } = &mut error {
        match code.as_str() {
            "ReadOnly" if hint.is_none() => {
                *hint = Some(
                    "To allow uploads, open the bucket in the instance's console and turn on \
                     adding files. Its key must be able to write."
                        .into(),
                );
            }
            "FileExists" if hint.is_none() => *hint = Some("Use --overwrite to replace.".into()),
            _ => {}
        }
    }
    error
}
