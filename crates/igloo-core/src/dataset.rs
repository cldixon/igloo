//! A dataset's files, and reading them: whole, or only the bytes that are needed.

use std::{
    fmt,
    fs::File,
    ops::Range,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use bytes::Bytes;
use reqwest::{Method, Response, StatusCode, header};
use tokio::{io::AsyncWriteExt, sync::OnceCell};
use url::Url;

use crate::{
    api::{DatasetDetail, FileEntry},
    client::Handle,
    error::{Error, Result},
    http::{bucket_refusal, network, read, refusal, unexpected},
    name::{Kind, is_local},
    progress::Progress,
};

/// Signed links are good for 5 minutes. Used for a little less, for clocks and slow requests.
const LINK_LIFE: Duration = Duration::from_secs(4 * 60);

/// A dataset as it was when it was opened: its description and its files.
#[derive(Clone)]
pub struct Dataset {
    handle: Handle,
    detail: Arc<DatasetDetail>,
    files: Arc<[RemoteFile]>,
}

impl Dataset {
    pub(crate) fn new(handle: Handle, detail: DatasetDetail, files: Vec<FileEntry>) -> Self {
        let files = files
            .into_iter()
            .map(|entry| RemoteFile::new(handle.clone(), entry));
        Self {
            files: files.collect(),
            detail: Arc::new(detail),
            handle,
        }
    }

    pub fn handle(&self) -> &Handle {
        &self.handle
    }

    pub fn detail(&self) -> &DatasetDetail {
        &self.detail
    }

    /// `data.example.com/flows`.
    pub fn name(&self) -> String {
        let address = self.handle.instance().address();
        format!("{address}/{}", self.detail.dataset.slug)
    }

    /// Every file, in the instance's order, which is by path.
    pub fn files(&self) -> &[RemoteFile] {
        &self.files
    }

    pub fn file(&self, path: &str) -> Result<RemoteFile> {
        let found = self.files.iter().find(|file| file.path() == path);
        found
            .cloned()
            .ok_or_else(|| Error::FileNotFound(path.into()))
    }

    /// The files that can be read as tables.
    pub fn tables(&self) -> Vec<RemoteFile> {
        let tables = self.files.iter().filter(|file| file.is_table());
        tables.cloned().collect()
    }

    /// The files chosen by paths, folders ending in "/", or patterns with `*` and `?`. Every one
    /// has to match something.
    pub fn select(&self, patterns: &[String]) -> Result<Vec<RemoteFile>> {
        for pattern in patterns {
            if !self.files.iter().any(|file| matches(pattern, file.path())) {
                return Err(Error::FileNotFound(pattern.clone()));
            }
        }
        let chosen = |file: &&RemoteFile| patterns.iter().any(|p| matches(p, file.path()));
        Ok(self.files.iter().filter(chosen).cloned().collect())
    }
}

/// `*` and `?` stay within a folder, and `**` does not.
fn matches(pattern: &str, path: &str) -> bool {
    fn glob(pattern: &[u8], path: &[u8]) -> bool {
        match (pattern, path) {
            ([], []) => true,
            ([b'*', b'*', b'/', rest @ ..], _) if glob(rest, path) => true,
            ([b'*', b'*', rest @ ..], _) => (0..=path.len()).any(|at| glob(rest, &path[at..])),
            ([b'*', rest @ ..], _) => {
                let end = path.iter().position(|c| *c == b'/').unwrap_or(path.len());
                (0..=end).any(|at| glob(rest, &path[at..]))
            }
            ([b'?', p @ ..], [c, rest @ ..]) if *c != b'/' => glob(p, rest),
            ([a, p @ ..], [b, rest @ ..]) => a == b && glob(p, rest),
            _ => false,
        }
    }
    path == pattern
        || (pattern.ends_with('/') && path.starts_with(pattern))
        || (pattern.contains(['*', '?']) && glob(pattern.as_bytes(), path.as_bytes()))
}

/// One file of a dataset. Cheap to clone; clones share what was fetched.
#[derive(Clone)]
pub struct RemoteFile(pub(crate) Arc<Inner>);

pub(crate) struct Inner {
    handle: Handle,
    entry: FileEntry,
    /// The last signed link, while it is good.
    link: Mutex<Option<(Url, Instant)>>,
    /// A copy on this computer, for formats that are read whole.
    copy: OnceCell<Arc<File>>,
    /// The last bytes, where Parquet keeps its footer. Several readers ask for them.
    tail: OnceCell<Bytes>,
    /// The columns, for formats where finding out means reading everything.
    pub(crate) schema: OnceCell<arrow_schema::SchemaRef>,
}

/// How much of the end of a Parquet file is fetched at once.
pub(crate) const TAIL: usize = 64 * 1024;

impl fmt::Debug for RemoteFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "RemoteFile({:?})", self.path())
    }
}

/// An answer with a file's bytes, and where it came from.
struct Body {
    response: Response,
    url: Url,
}

impl RemoteFile {
    pub(crate) fn new(handle: Handle, entry: FileEntry) -> Self {
        Self(Arc::new(Inner {
            handle,
            entry,
            link: Mutex::default(),
            copy: OnceCell::new(),
            tail: OnceCell::new(),
            schema: OnceCell::new(),
        }))
    }

    pub fn entry(&self) -> &FileEntry {
        &self.0.entry
    }

    pub fn path(&self) -> &str {
        &self.0.entry.path
    }

    pub fn size(&self) -> u64 {
        self.0.entry.size
    }

    /// The file's address, which does not change.
    pub fn url(&self) -> Url {
        self.0.handle.file_url(self.path())
    }

    /// `data.example.com/flows/2026/may.csv`.
    pub fn name(&self) -> String {
        let address = self.0.handle.instance().address();
        match &self.0.handle.kind {
            Kind::Dataset(slug) => format!("{address}/{slug}/{}", self.path()),
            Kind::Share(_) => self.path().into(),
        }
    }

    fn link(&self) -> std::sync::MutexGuard<'_, Option<(Url, Instant)>> {
        self.0.link.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ask for the file, or part of it, once. The instance answers with the bytes or with a signed
    /// link to them. The token goes to the instance only.
    async fn request(&self, headers: &[(header::HeaderName, String)]) -> Result<Body> {
        let instance = self.0.handle.instance();
        let http = &instance.http;
        let ask = async |url: &Url, token| {
            let mut request = http.request(Method::GET, url, token);
            for (name, value) in headers {
                request = request.header(name, value);
            }
            http.send(request, url).await
        };
        let saved = self.link().clone();
        let saved = saved.filter(|(_, since)| since.elapsed() < LINK_LIFE);
        let had_link = saved.is_some();
        let link = match saved {
            Some((link, _)) => link,
            None => {
                let mut url = self.url();
                // The token is kept from the bucket here, so a link is safe to ask for.
                url.query_pairs_mut().append_pair("redirect", "1");
                let response = ask(&url, instance.token.as_ref()).await?;
                let status = response.status();
                if status.is_success() || status == StatusCode::RANGE_NOT_SATISFIABLE {
                    return Ok(Body { response, url });
                }
                let to = response.headers().get(header::LOCATION);
                let to = to
                    .filter(|_| status.is_redirection())
                    .and_then(|to| url.join(to.to_str().ok()?).ok());
                let Some(link) = to else {
                    return Err(match status {
                        // The dataset was there a moment ago.
                        StatusCode::NOT_FOUND => Error::FileNotFound(self.path().into()),
                        _ => instance.explain(refusal(response, &url).await),
                    });
                };
                // An instance on the internet has no business sending us to things in here.
                let allowed = match link.scheme() {
                    "https" => !is_local(&link) || instance.address().is_local(),
                    "http" => is_local(&link) && instance.address().is_local(),
                    _ => false,
                };
                if !allowed {
                    return Err(unexpected(
                        &url,
                        "it sends you on to an address that is not safe to follow",
                    ));
                }
                *self.link() = Some((link.clone(), Instant::now()));
                link
            }
        };
        let response = ask(&link, None).await?;
        if !response.status().is_success() && response.status() != StatusCode::RANGE_NOT_SATISFIABLE
        {
            self.link().take();
            let error = bucket_refusal(response, &link).await;
            // An old link may have run out. A new one that is refused will not get better.
            return Err(match error {
                Error::Bucket { host, code, .. } if had_link => Error::Bucket {
                    host,
                    status: 503,
                    code,
                },
                error => error,
            });
        }
        Ok(Body {
            response,
            url: link,
        })
    }

    /// Whether the answer is about another state of the file than the one that was listed.
    fn is_changed(&self, response: &Response) -> bool {
        let now = response.headers().get(header::ETAG);
        match (now.and_then(|v| v.to_str().ok()), &self.0.entry.etag) {
            (Some(now), Some(then)) => plain_etag(now) != plain_etag(then),
            _ => false,
        }
    }

    /// Fetch part of the file.
    pub async fn read_range(&self, range: Range<u64>) -> Result<Bytes> {
        let size = self.size();
        if range.start > range.end || range.end > size {
            return Err(Error::Unsupported(format!(
                "bytes {range:?} are outside {}, which has {size}",
                self.path()
            )));
        }
        if range.is_empty() {
            return Ok(Bytes::new());
        }
        let wanted = (range.end - range.start) as usize;
        let headers = [(
            header::RANGE,
            format!("bytes={}-{}", range.start, range.end - 1),
        )];
        let mut failures = 0;
        loop {
            let attempt = async {
                let Body { response, url } = self.request(&headers).await?;
                if self.is_changed(&response) {
                    return Err(Error::Changed(self.path().into()));
                }
                let whole = range == (0..size) && response.status() == StatusCode::OK;
                if !whole && content_range(&response) != Some((range.start, size)) {
                    return Err(match response.status() {
                        StatusCode::OK => unexpected(&url, "it cannot send part of a file"),
                        _ => Error::Changed(self.path().into()),
                    });
                }
                let bytes = read(response, &url, wanted).await?;
                if bytes.len() != wanted {
                    return Err(Error::Network {
                        host: crate::name::host(&url),
                        message: "the connection ended early".into(),
                    });
                }
                Ok(bytes)
            };
            match attempt.await {
                Ok(bytes) => return Ok(bytes),
                Err(error) => {
                    failures += 1;
                    self.0.handle.instance().http.pause(error, failures).await?;
                }
            }
        }
    }

    /// Like [`read_range`](Self::read_range), but the end of the file is fetched only once.
    pub(crate) async fn read_part(&self, range: Range<u64>) -> Result<Bytes> {
        let size = self.size();
        let start = size.saturating_sub(TAIL as u64);
        if range.start < start || range.end > size || range.is_empty() {
            return self.read_range(range).await;
        }
        let tail = self.0.tail.get_or_try_init(|| self.read_range(start..size));
        let within = (range.start - start) as usize..(range.end - start) as usize;
        Ok(tail.await?.slice(within))
    }

    /// Fetch several parts. Close ones are fetched together.
    pub(crate) async fn read_parts(&self, ranges: &[Range<u64>]) -> Result<Vec<Bytes>> {
        let fetch = |range| self.read_part(range);
        object_store::coalesce_ranges(ranges, fetch, 256 * 1024).await
    }

    /// Append the file from byte `at` on to `out`, which has everything before it. When the
    /// connection breaks, goes on where it was. Starts over if the file is not the same any more.
    pub(crate) async fn fetch(
        &self,
        out: &mut tokio::fs::File,
        mut at: u64,
        progress: &dyn Progress,
    ) -> Result<()> {
        let size = self.size();
        let mut failures = 0;
        while at < size {
            let started_at = at;
            let result = self.fetch_some(out, &mut at, progress).await;
            let Err(error) = result else { continue };
            // As long as it gets anywhere, it is worth going on.
            failures = if at > started_at { 1 } else { failures + 1 };
            self.0.handle.instance().http.pause(error, failures).await?;
        }
        out.flush().await?;
        Ok(())
    }

    async fn fetch_some(
        &self,
        out: &mut tokio::fs::File,
        at: &mut u64,
        progress: &dyn Progress,
    ) -> Result<()> {
        let size = self.size();
        let mut headers = Vec::new();
        if *at > 0 {
            headers.push((header::RANGE, format!("bytes={at}-")));
            if let Some(etag) = &self.0.entry.etag {
                headers.push((header::IF_RANGE, etag.trim_start_matches("W/").into()));
            }
        }
        let Body { mut response, url } = self.request(&headers).await?;
        if self.is_changed(&response) {
            return Err(Error::Changed(self.path().into()));
        }
        if response.status() == StatusCode::OK {
            // All of it, wanted or not.
            if *at > 0 {
                progress.advance(-(*at as i64));
                restart(out).await?;
                *at = 0;
            }
        } else if content_range(&response) != Some((*at, size)) {
            return Err(Error::Changed(self.path().into()));
        }
        while let Some(chunk) = response.chunk().await.map_err(|e| network(&url, e))? {
            if *at + chunk.len() as u64 > size {
                return Err(Error::Changed(self.path().into()));
            }
            out.write_all(&chunk).await?;
            *at += chunk.len() as u64;
            progress.advance(chunk.len() as i64);
        }
        if *at < size {
            return Err(Error::Network {
                host: crate::name::host(&url),
                message: "the connection ended early".into(),
            });
        }
        Ok(())
    }

    /// The whole file, in a temporary one without a name, fetched once.
    pub(crate) async fn copy(&self) -> Result<Arc<File>> {
        let copy = self.0.copy.get_or_try_init(async || {
            let file = tempfile::tempfile()?;
            let mut out = tokio::fs::File::from_std(file);
            self.fetch(&mut out, 0, &()).await?;
            Ok::<_, Error>(Arc::new(out.into_std().await))
        });
        copy.await.cloned()
    }
}

async fn restart(out: &mut tokio::fs::File) -> Result<()> {
    use tokio::io::AsyncSeekExt;
    out.flush().await?;
    out.set_len(0).await?;
    out.rewind().await?;
    Ok(())
}

fn plain_etag(etag: &str) -> &str {
    etag.trim_start_matches("W/").trim_matches('"')
}

/// The first byte and the whole size of a partial answer.
fn content_range(response: &Response) -> Option<(u64, u64)> {
    if response.status() != StatusCode::PARTIAL_CONTENT {
        return None;
    }
    let value = response.headers().get(header::CONTENT_RANGE)?.to_str().ok();
    let (range, size) = value?.strip_prefix("bytes ")?.split_once('/')?;
    let start = range.split('-').next()?;
    Some((start.parse().ok()?, size.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn patterns() {
        for (pattern, path, expected) in [
            ("a.csv", "a.csv", true),
            ("a.csv", "x/a.csv", false),
            ("2026/", "2026/may/a.csv", true),
            ("2026", "2026/a.csv", false),
            ("2026/*.csv", "2026/a.csv", true),
            ("2026/*.csv", "2026/may/a.csv", false),
            ("*.csv", "a.parquet", false),
            ("**/*.csv", "a.csv", true),
            ("**/*.csv", "x/y/a.csv", true),
            ("**.csv", "x/a.csv", true),
            ("a?c", "a/c", false),
            ("[a].csv", "[a].csv", true),
        ] {
            assert_eq!(matches(pattern, path), expected, "{pattern} {path}");
        }
    }
}
