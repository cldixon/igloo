//! A resolved dataset and verified reads of its files.

use std::{
    fs::File,
    ops::Range,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicI64, Ordering::Relaxed},
    },
};

use bytes::{Bytes, BytesMut};
use futures::{StreamExt, TryStreamExt, stream};
use positioned_io::{ReadAt, WriteAt};
use tokio::sync::{OnceCell, RwLock};

use crate::cache::{Cache, CacheKey, Visibility};
use crate::error::{Error, LocationProblem, ProblemKind, Result};
use crate::hash::{Blake3, Sha256, Sha256Hasher, VerifiedOutboard, blocking};
use crate::http::Http;
use crate::location::{Part, Source};
use crate::manifest::{FileEntry, Manifest, manifest_key, object_url};
use crate::name::{Did, Handle, Name, Slug};
use crate::progress::{Progress, Stage};
use crate::record::{DatasetRecord, Location, ManifestRef, VersionRecord};

/// Files from this size on are downloaded in parallel pieces.
const PARALLEL_FROM: u64 = 16 * 1024 * 1024;
/// The largest piece fetched by one request.
const SEGMENT: u64 = 4 * 1024 * 1024;
/// Ranges closer together than this are fetched as one: the gap costs less than a request.
const COALESCE_GAP: u64 = 128 * 1024;
/// Files written at once by [`Dataset::fetch_all`].
const FILES_AT_ONCE: usize = 4;

/// Services and settings that reads share with their client.
#[derive(Clone)]
pub(crate) struct ReadContext {
    pub http: Http,
    pub cache: Option<Cache>,
    pub cache_downloads: bool,
    pub concurrency: usize,
    pub whole_file_limit: u64,
}

/// How to read parts of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReadOptions {
    /// Allow parts that cannot be verified (the file has no outboard) to be returned as the
    /// location sent them. Parts that can be verified still are.
    pub unverified: bool,
}

pub(crate) struct Inner {
    pub ctx: ReadContext,
    pub did: Did,
    pub handle: Option<Handle>,
    pub private: bool,
    pub record: DatasetRecord,
    pub version: VersionRecord,
    pub manifest: Manifest,
    pub manifest_bytes: Bytes,
    pub manifest_ref: ManifestRef,
    pub sources: Vec<Source>,
    pub problems: Problems,
}

/// What went wrong at each location so far.
#[derive(Default)]
pub(crate) struct Problems(Mutex<Vec<LocationProblem>>);

impl Problems {
    /// Remember a failure, and try this source later than the others from now on.
    pub fn add(&self, source: &Source, what: &str, error: &Error) -> LocationProblem {
        let problem = LocationProblem {
            location: source.location.url().into(),
            what: what.into(),
            kind: error.problem_kind(),
            message: error.to_string(),
        };
        source.note(problem.kind);
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if !all.contains(&problem) {
            tracing::warn!(%problem, "a location failed");
            // Enough to report; a long-lived dataset must not grow without end.
            if all.len() < 1000 {
                all.push(problem.clone());
            }
        }
        problem
    }

    /// Remember a location that cannot be used at all.
    pub fn skipped(&self, location: &str, error: &Error) {
        tracing::warn!(%error, "skipping a location");
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        all.push(LocationProblem {
            location: location.into(),
            what: "every file".into(),
            kind: ProblemKind::Unavailable,
            message: error.to_string(),
        });
    }

    fn list(&self) -> Vec<LocationProblem> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// Goes through a dataset's sources until one works: the healthy ones first, in the record's
/// order, then those that have failed before.
///
/// Whatever is fetched must be verified before it counts as a success.
pub(crate) struct Attempts<'a> {
    left: std::vec::IntoIter<&'a Source>,
    problems: &'a Problems,
    what: String,
    failed: Vec<LocationProblem>,
}

impl<'a> Attempts<'a> {
    pub fn new(sources: &'a [Source], problems: &'a Problems, what: impl Into<String>) -> Self {
        let mut left: Vec<_> = sources.iter().collect();
        left.sort_by_key(|source| source.trouble());
        Self {
            left: left.into_iter(),
            problems,
            what: what.into(),
            failed: Vec::new(),
        }
    }

    pub fn next(&mut self) -> Option<&'a Source> {
        self.left.next()
    }

    /// Note that a source failed. Returns the error if trying another source is pointless.
    pub fn failed(&mut self, source: &Source, error: Error) -> Result<()> {
        // A full disk is not a location's fault.
        if matches!(error, Error::Io(_)) {
            return Err(error);
        }
        self.failed
            .push(self.problems.add(source, &self.what, &error));
        Ok(())
    }

    /// The error to report once there are no sources left.
    pub fn exhausted(self) -> Error {
        let problems = if self.failed.is_empty() {
            // Nothing to try: say why each location was skipped.
            self.problems.list()
        } else {
            self.failed
        };
        Error::AllLocationsFailed {
            what: self.what,
            problems,
        }
    }
}

/// How to fetch an object that fits in memory.
#[derive(Clone)]
enum Get {
    Whole { limit: u64 },
    Range(Range<u64>),
}

/// One version of a dataset: its records, its manifest and access to its files.
///
/// Cheap to clone. It stays on the version it was resolved to, even if a new one is published.
#[derive(Clone)]
pub struct Dataset(pub(crate) Arc<Inner>);

impl std::fmt::Debug for Dataset {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Dataset({})", self.pinned())
    }
}

impl Dataset {
    /// The owner's DID.
    pub fn owner(&self) -> &Did {
        &self.0.did
    }

    /// The owner's handle, when the dataset was named by it. Verified in both directions.
    pub fn handle(&self) -> Option<&Handle> {
        self.0.handle.as_ref()
    }

    /// The dataset's short name.
    pub fn slug(&self) -> &Slug {
        &self.0.record.name
    }

    /// The name that will always mean exactly these bytes. Show it after every load.
    pub fn pinned(&self) -> Name {
        Name::pinned(
            self.0.did.clone(),
            self.slug().clone(),
            self.0.manifest_ref.sha256,
        )
    }

    pub fn is_private(&self) -> bool {
        self.0.private
    }

    /// The dataset record. Its `latest` may be newer than this version.
    pub fn record(&self) -> &DatasetRecord {
        &self.0.record
    }

    /// This version's record.
    pub fn version(&self) -> &VersionRecord {
        &self.0.version
    }

    pub fn manifest(&self) -> &Manifest {
        &self.0.manifest
    }

    /// The manifest exactly as published. These bytes hash to [`manifest_ref`](Self::manifest_ref).
    pub fn manifest_bytes(&self) -> &Bytes {
        &self.0.manifest_bytes
    }

    pub fn manifest_ref(&self) -> ManifestRef {
        self.0.manifest_ref
    }

    /// The files, sorted by path.
    pub fn files(&self) -> &[FileEntry] {
        &self.0.manifest.files
    }

    /// Locations that failed or served corrupt bytes so far. Reads that succeeded elsewhere do not
    /// report these otherwise.
    pub fn problems(&self) -> Vec<LocationProblem> {
        self.0.problems.list()
    }

    /// A handle for reading one file. Nothing is fetched yet.
    pub fn open(&self, path: &str) -> Result<DatasetFile> {
        self.open_with(path, ReadOptions::default())
    }

    pub fn open_with(&self, path: &str, options: ReadOptions) -> Result<DatasetFile> {
        self.files()
            .binary_search_by(|file| file.path.as_bytes().cmp(path.as_bytes()))
            .map(|index| self.file_at(index, options))
            .map_err(|_| Error::FileNotFound(path.into()))
    }

    fn file_at(&self, index: usize, options: ReadOptions) -> DatasetFile {
        DatasetFile {
            dataset: self.clone(),
            index,
            options,
            outboard: Arc::default(),
            whole: Arc::default(),
            progress: Arc::new(()),
        }
    }

    /// Download every file below `dir`, at its path in the dataset. Returns what was written, in
    /// the order of [`files`](Self::files).
    ///
    /// Files that are already there with the right contents are kept, so an interrupted download
    /// can be continued by calling this again.
    pub async fn fetch_all(&self, dir: impl AsRef<Path>) -> Result<Vec<PathBuf>> {
        let all = (0..self.files().len()).collect();
        self.fetch_indices(all, dir.as_ref(), Arc::new(())).await
    }

    /// [`fetch_all`](Self::fetch_all) for some files, by their paths, with progress.
    pub async fn fetch(
        &self,
        paths: &[&str],
        dir: impl AsRef<Path>,
        progress: Arc<dyn Progress>,
    ) -> Result<Vec<PathBuf>> {
        let indices = paths
            .iter()
            .map(|path| self.open(path).map(|file| file.index))
            .collect::<Result<_>>()?;
        self.fetch_indices(indices, dir.as_ref(), progress).await
    }

    async fn fetch_indices(
        &self,
        indices: Vec<usize>,
        dir: &Path,
        progress: Arc<dyn Progress>,
    ) -> Result<Vec<PathBuf>> {
        let total = indices.iter().map(|index| self.files()[*index].size).sum();
        progress.start(Stage::Downloading, total);
        let first = Attempts::new(&self.0.sources, &self.0.problems, "links").next();
        if indices.len() > 1
            && let Some(first) = first
            && let Err(error) = first
                .prepare(&self.0.manifest_ref.sha256, self.files())
                .await
        {
            // Each file asks again and falls back to other locations by itself.
            tracing::debug!(%error, "could not get links ahead of time");
        }
        let targets: Vec<_> = indices
            .iter()
            .map(|index| local_path(dir, &self.files()[*index].path))
            .collect::<Result<_>>()?;
        // Made one at a time: a dataset may have 100,000 files.
        let downloads = targets
            .clone()
            .into_iter()
            .zip(indices)
            .map(|(target, index)| {
                let file = self.file_at(index, ReadOptions::default());
                download(file, target, progress.clone())
            });
        let result = stream::iter(downloads)
            .buffered(FILES_AT_ONCE)
            .try_collect::<()>()
            .await;
        progress.finish();
        result.map(|()| targets)
    }
}

/// What one location really serves. See [`Dataset::check_locations`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocationReport {
    pub location: Location,
    /// Files that arrived whole with the right contents.
    pub good_files: u64,
    pub problems: Vec<LocationProblem>,
}

impl Dataset {
    /// Check that a public location has this version's manifest, whether or not the record lists
    /// it. For a look before announcing a mirror.
    pub async fn check_public_copy(&self, url: &str) -> Result<()> {
        let http = &self.0.ctx.http;
        http.follow(url)?;
        let ManifestRef { sha256, size } = self.manifest_ref();
        let url = object_url(url, &manifest_key(&sha256))?;
        let bytes = http.get(&url, size).await?;
        Manifest::parse_verified(&bytes, sha256, Some(size)).map(drop)
    }

    /// Download everything from every location and compare it with the manifest. Keeps nothing.
    /// Locations that had to be skipped are in [`problems`](Self::problems) only.
    pub async fn check_locations(
        &self,
        progress: Arc<dyn Progress>,
    ) -> Result<Vec<LocationReport>> {
        let inner = &self.0;
        let each: u64 = self.files().iter().map(|file| file.size).sum();
        progress.start(Stage::Downloading, each * inner.sources.len() as u64);
        let mut reports = Vec::new();
        for source in &inner.sources {
            let mut problems = Vec::new();
            let mut problem = |what: &str, error: &Error| {
                problems.push(LocationProblem {
                    location: source.location.url().into(),
                    what: what.into(),
                    kind: error.problem_kind(),
                    message: error.to_string(),
                });
            };
            let ManifestRef { sha256, size } = inner.manifest_ref;
            let manifest = source.manifest(&inner.ctx.http, &sha256, size).await;
            if let Err(error) =
                manifest.and_then(|bytes| Manifest::parse_verified(&bytes, sha256, Some(size)))
            {
                problem("manifest", &error);
            }
            if let Err(error) = source.prepare(&sha256, self.files()).await {
                tracing::debug!(%error, "could not get links ahead of time");
            }
            let checks: Vec<_> = (0..self.files().len())
                .map(|index| {
                    let file = self.file_at(index, ReadOptions::default());
                    async move {
                        let result = file.check_at(source).await;
                        (index, result)
                    }
                })
                .collect();
            let mut checks = stream::iter(checks).buffered(FILES_AT_ONCE);
            let mut good_files = 0;
            while let Some((index, result)) = checks.next().await {
                let file = &self.files()[index];
                progress.advance(file.size as i64);
                match result {
                    Ok(()) => good_files += 1,
                    Err(error @ Error::Io(_)) => return Err(error),
                    Err(error) => problem(&file.path, &error),
                }
            }
            reports.push(LocationReport {
                location: source.location.clone(),
                good_files,
                problems,
            });
        }
        progress.finish();
        Ok(reports)
    }
}

async fn download(
    mut file: DatasetFile,
    target: PathBuf,
    progress: Arc<dyn Progress>,
) -> Result<()> {
    let counter = Arc::new(Counter {
        progress,
        seen: AtomicI64::new(0),
    });
    file.progress = counter.clone();
    file.download_to(target).await?;
    // Nothing was fetched if it was there already, and too much if a location failed halfway.
    let seen = counter.seen.load(Relaxed);
    counter.advance(file.size() as i64 - seen);
    Ok(())
}

/// Passes on progress and remembers how much there was.
struct Counter {
    progress: Arc<dyn Progress>,
    seen: AtomicI64,
}

impl Progress for Counter {
    fn advance(&self, bytes: i64) {
        self.seen.fetch_add(bytes, Relaxed);
        self.progress.advance(bytes);
    }
}

/// Where a file of a dataset goes below `dir`. Manifest paths are already free of `..`, but not of
/// names that mean something else on Windows, such as `C:x`.
fn local_path(dir: &Path, path: &str) -> Result<PathBuf> {
    if cfg!(windows) && path.contains([':', '*', '?', '"', '<', '>', '|']) {
        return Err(Error::Unsupported(format!(
            "{path:?} is not a valid file name on Windows"
        )));
    }
    Ok(path
        .split('/')
        .fold(dir.to_owned(), |dir, segment| dir.join(segment)))
}

/// One file of a [`Dataset`]. Clones share what they have already fetched.
#[derive(Clone)]
pub struct DatasetFile {
    dataset: Dataset,
    index: usize,
    options: ReadOptions,
    outboard: Arc<OnceCell<Arc<VerifiedOutboard>>>,
    whole: Arc<OnceCell<Arc<File>>>,
    progress: Arc<dyn Progress>,
}

impl std::fmt::Debug for DatasetFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "DatasetFile({:?} of {})",
            self.entry().path,
            self.dataset.pinned()
        )
    }
}

impl DatasetFile {
    pub fn dataset(&self) -> &Dataset {
        &self.dataset
    }

    /// What the manifest says about this file.
    pub fn entry(&self) -> &FileEntry {
        &self.dataset.files()[self.index]
    }

    pub fn size(&self) -> u64 {
        self.entry().size
    }

    fn inner(&self) -> &Inner {
        &self.dataset.0
    }

    fn visibility(&self) -> Visibility {
        if self.inner().private {
            Visibility::Private
        } else {
            Visibility::Public
        }
    }

    /// Read part of the file, verified.
    ///
    /// With an outboard, only the 64 KiB groups around the range are fetched. Without one, the
    /// whole file is fetched first (and kept) up to the client's limit; beyond it this fails with
    /// [`Error::PartialReadUnavailable`], unless [`ReadOptions::unverified`] is set.
    pub async fn read_range(&self, range: Range<u64>) -> Result<Bytes> {
        Ok(self.read_ranges(&[range]).await?.pop().unwrap_or_default())
    }

    /// Read several parts at once, fetching nearby ones together. Results are in the order asked.
    pub async fn read_ranges(&self, ranges: &[Range<u64>]) -> Result<Vec<Bytes>> {
        let size = self.size();
        for range in ranges {
            if range.start > range.end || range.end > size {
                return Err(Error::InvalidRange {
                    start: range.start,
                    end: range.end,
                    size,
                });
            }
        }
        if ranges.iter().all(Range::is_empty) {
            return Ok(vec![Bytes::new(); ranges.len()]);
        }
        if let Some(file) = self.local().await? {
            return read_local(file, ranges.to_vec()).await;
        }
        if let Some(outboard) = self.outboard().await? {
            match self.fetch_ranges(ranges, Some(outboard)).await {
                // Perhaps the locations cannot serve ranges but can serve the file.
                Err(Error::AllLocationsFailed { .. }) if size <= self.whole_file_limit() => {}
                result => return result,
            }
        } else if self.options.unverified {
            return self.fetch_ranges(ranges, None).await;
        }
        let limit = self.whole_file_limit();
        if size > limit {
            return Err(Error::PartialReadUnavailable {
                path: self.entry().path.clone(),
                size,
                limit,
            });
        }
        read_local(self.whole().await?, ranges.to_vec()).await
    }

    /// Read the whole file into memory, verified.
    pub async fn read(&self) -> Result<Bytes> {
        let size = self.size();
        read_local(self.whole().await?, std::iter::once(0..size).collect())
            .await
            .map(|mut parts| parts.pop().unwrap_or_default())
    }

    /// Write the whole file to `path`, verified. The file appears only once it is complete, and
    /// missing directories are created. A file already there with the right contents is kept.
    pub async fn download_to(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path.as_ref().to_owned();
        let (target, size, sha256) = (path.clone(), self.size(), self.entry().sha256);
        let already_there = blocking(move || {
            let Ok(file) = File::open(&target) else {
                return Ok(false);
            };
            let meta = file.metadata()?;
            Ok(meta.is_file() && meta.len() == size && Sha256::of_reader(file)? == sha256)
        });
        if already_there.await? {
            return Ok(());
        }

        let dir = match path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.to_owned(),
            _ => PathBuf::from("."),
        };
        let temporary = blocking(move || {
            std::fs::create_dir_all(&dir)?;
            let mut builder = tempfile::Builder::new();
            builder.prefix(".igloo-");
            #[cfg(unix)]
            {
                // Temporary files are private by default; this one becomes an ordinary file.
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o666));
            }
            Ok(builder.tempfile_in(dir)?)
        })
        .await?;

        let ctx = &self.inner().ctx;
        let keep = ctx.cache_downloads && ctx.cache.is_some();
        let source = if keep {
            Some(self.whole().await?)
        } else {
            self.local().await?
        };
        match source {
            Some(source) => {
                let mut target = temporary.as_file().try_clone()?;
                blocking(move || {
                    // Shared with other readers, so read by position instead of moving its cursor.
                    let mut source = positioned_io::Cursor::new(&*source);
                    std::io::copy(&mut source, &mut target)?;
                    Ok(())
                })
                .await?;
            }
            None => {
                self.fetch_whole(Arc::new(temporary.as_file().try_clone()?))
                    .await?
            }
        }
        blocking(move || {
            temporary.persist(path).map_err(|e| e.error)?;
            Ok(())
        })
        .await
    }

    fn whole_file_limit(&self) -> u64 {
        self.inner().ctx.whole_file_limit
    }

    /// The whole file, if it was already fetched or is in the cache.
    async fn local(&self) -> Result<Option<Arc<File>>> {
        if let Some(file) = self.whole.get() {
            return Ok(Some(file.clone()));
        }
        let Some(cache) = self.inner().ctx.cache.clone() else {
            return Ok(None);
        };
        let (visibility, entry) = (self.visibility(), self.entry());
        let (key, size) = (CacheKey::Blob(entry.sha256), entry.size);
        let Some(file) = blocking(move || Ok(cache.open(visibility, &key, size))).await? else {
            return Ok(None);
        };
        Ok(Some(
            self.whole
                .get_or_init(async || Arc::new(file))
                .await
                .clone(),
        ))
    }

    /// The whole file, fetched if needed. An open file stays readable even if the cache is
    /// cleared meanwhile.
    pub(crate) async fn whole(&self) -> Result<Arc<File>> {
        if let Some(file) = self.local().await? {
            return Ok(file);
        }
        self.whole
            .get_or_try_init(|| self.fetch_to_cache())
            .await
            .cloned()
    }

    async fn fetch_to_cache(&self) -> Result<Arc<File>> {
        let (cache, visibility) = (self.inner().ctx.cache.clone(), self.visibility());
        let temporary = match &cache {
            Some(cache) => {
                let cache = cache.clone();
                blocking(move || Ok(cache.temporary(visibility).ok())).await?
            }
            None => None,
        };
        let Some(temporary) = temporary else {
            // No cache, or a read-only one: an unnamed file that disappears with its last reader.
            let file = Arc::new(blocking(|| Ok(tempfile::tempfile()?)).await?);
            self.fetch_whole(file.clone()).await?;
            return Ok(file);
        };
        let file = Arc::new(temporary.reopen()?);
        self.fetch_whole(file.clone()).await?;
        let key = CacheKey::Blob(self.entry().sha256);
        blocking(move || {
            // The bytes are good and open either way.
            if let Some(cache) = cache
                && let Err(error) = cache.commit(temporary, visibility, &key)
            {
                tracing::warn!(%error, "could not keep a file in the cache");
            }
            Ok(())
        })
        .await?;
        Ok(file)
    }

    /// Fill `target`, which must be empty, with the whole file and check its sha256.
    async fn fetch_whole(&self, target: Arc<File>) -> Result<()> {
        let target = Target::new(target, self.progress.clone());
        let (size, expected) = (self.size(), self.entry().sha256);
        let mismatch =
            || Error::verification(&self.entry().path, "its sha256 does not match the manifest");
        if size == 0 {
            return if Sha256::of(b"") == expected {
                Ok(())
            } else {
                Err(mismatch())
            };
        }

        if size >= PARALLEL_FROM
            && let Some(outboard) = self.outboard().await?
        {
            // Pieces are verified one by one, so they can come from different locations.
            let pieces = segments(0..size).map(|range| {
                self.clone()
                    .copy_segment(range, outboard.clone(), target.clone())
            });
            let pieces = stream::iter(pieces).buffer_unordered(self.inner().ctx.concurrency);
            match pieces.try_collect::<()>().await {
                Ok(()) if target.sha256().await? == expected => return Ok(()),
                // The manifest contradicts itself: every piece matched `blake3`. No location can
                // do better.
                Ok(()) => return Err(mismatch()),
                Err(error @ Error::Io(_)) => return Err(error),
                Err(error) => tracing::debug!(%error, "falling back to a plain download"),
            }
        }

        let inner = self.inner();
        let mut attempts = Attempts::new(&inner.sources, &inner.problems, &self.entry().path);
        while let Some(source) = attempts.next() {
            match self.fetch_whole_from(source, &target).await {
                Ok(actual) if actual == expected => return Ok(()),
                Ok(_) => attempts.failed(source, mismatch())?,
                Err(error) => attempts.failed(source, error)?,
            }
        }
        Err(attempts.exhausted())
    }

    /// Whether a location serves this file, and its outboard, as the manifest says.
    async fn check_at(&self, source: &Source) -> Result<()> {
        let file = blocking(|| Ok(tempfile::tempfile()?)).await?;
        let target = Target::new(Arc::new(file), self.progress.clone());
        if self.size() == 0 {
            // Nothing to range over, but it has to be there.
            self.stream_from(source, &target).await?;
        } else if self.fetch_whole_from(source, &target).await? != self.entry().sha256 {
            return Err(Error::verification(
                &self.entry().path,
                "its sha256 does not match the manifest",
            ));
        }
        if let Some((root, reference)) = self.entry().partial() {
            let get = Get::Whole {
                limit: reference.size,
            };
            let bytes = self.fetch(source, Part::Outboard, get).await?;
            VerifiedOutboard::new(root, self.size(), &bytes)?;
        }
        Ok(())
    }

    async fn copy_segment(
        self,
        range: Range<u64>,
        outboard: Arc<VerifiedOutboard>,
        target: Target,
    ) -> Result<()> {
        let start = range.start;
        target
            .write(start, self.fetch_segment(range, Some(outboard)).await?)
            .await
    }

    /// Download from one source and return the sha256 of what arrived.
    async fn fetch_whole_from(&self, source: &Source, target: &Target) -> Result<Sha256> {
        target.settle().await;
        let size = self.size();
        if size >= PARALLEL_FROM {
            let pieces =
                segments(0..size).map(|range| self.copy_unverified(source, range, target.clone()));
            let pieces = stream::iter(pieces).buffer_unordered(self.inner().ctx.concurrency);
            match pieces.try_collect::<()>().await {
                Ok(()) => return target.sha256().await,
                Err(Error::RangeUnsupported { .. }) => {}
                Err(error) => return Err(error),
            }
        }
        let attempt = || self.stream_from(source, target);
        self.inner().ctx.http.retrying(attempt).await
    }

    async fn copy_unverified(
        &self,
        source: &Source,
        range: Range<u64>,
        target: Target,
    ) -> Result<()> {
        let start = range.start;
        target
            .write(
                start,
                self.fetch(source, Part::Data, Get::Range(range)).await?,
            )
            .await
    }

    async fn stream_from(&self, source: &Source, target: &Target) -> Result<Sha256> {
        target.settle().await;
        let (inner, size) = (self.inner(), self.size());
        let url = source
            .url(&inner.manifest_ref.sha256, self.entry(), Part::Data)
            .await?;
        let mut download = match inner.ctx.http.download(&url).await {
            Err(error) if source.renew(self.entry(), &error).await => {
                let url = source
                    .url(&inner.manifest_ref.sha256, self.entry(), Part::Data)
                    .await?;
                inner.ctx.http.download(&url).await?
            }
            result => result?,
        };
        let (mut hasher, mut received) = (Sha256Hasher::default(), 0);
        while let Some(bytes) = download.next().await? {
            let start = received;
            received += bytes.len() as u64;
            if received > size {
                break;
            }
            hasher.update(&bytes);
            target.write(start, bytes).await?;
        }
        if received == size {
            Ok(hasher.finish())
        } else {
            Err(Error::verification(
                &self.entry().path,
                format!("it is not {size} bytes"),
            ))
        }
    }

    /// Fetch bytes from one source, unverified. A signed link the store refuses is replaced once.
    async fn fetch(&self, source: &Source, part: Part, get: Get) -> Result<Bytes> {
        match self.fetch_once(source, part, get.clone()).await {
            Err(error) if source.renew(self.entry(), &error).await => {
                self.fetch_once(source, part, get).await
            }
            result => result,
        }
    }

    async fn fetch_once(&self, source: &Source, part: Part, get: Get) -> Result<Bytes> {
        let inner = self.inner();
        let url = source
            .url(&inner.manifest_ref.sha256, self.entry(), part)
            .await?;
        match get {
            Get::Whole { limit } => inner.ctx.http.get(&url, limit).await,
            Get::Range(range) => inner.ctx.http.get_range(&url, range).await,
        }
    }

    /// The file's outboard, checked against its root hash. `None` when the manifest has none or no
    /// location could provide it.
    async fn outboard(&self) -> Result<Option<Arc<VerifiedOutboard>>> {
        let Some((root, reference)) = self.entry().partial() else {
            return Ok(None);
        };
        let limit = reference.size;
        match self
            .outboard
            .get_or_try_init(|| self.fetch_outboard(root, limit))
            .await
        {
            Ok(outboard) => Ok(Some(outboard.clone())),
            Err(Error::AllLocationsFailed { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn fetch_outboard(&self, root: Blake3, limit: u64) -> Result<Arc<VerifiedOutboard>> {
        let (inner, visibility, size) = (self.inner(), self.visibility(), self.size());
        let key = CacheKey::Outboard(root);
        if let Some(cache) = inner.ctx.cache.clone() {
            let cached = blocking(move || {
                let bytes = cache.read(visibility, &key);
                Ok(bytes.and_then(|bytes| VerifiedOutboard::new(root, size, &bytes).ok()))
            });
            if let Some(outboard) = cached.await? {
                return Ok(Arc::new(outboard));
            }
        }
        let what = format!("{} (outboard)", self.entry().path);
        let mut attempts = Attempts::new(&inner.sources, &inner.problems, what);
        while let Some(source) = attempts.next() {
            let checked = match self
                .fetch(source, Part::Outboard, Get::Whole { limit })
                .await
            {
                Ok(bytes) => {
                    blocking(move || Ok((VerifiedOutboard::new(root, size, &bytes)?, bytes))).await
                }
                Err(error) => Err(error),
            };
            match checked {
                Ok((outboard, bytes)) => {
                    store(&inner.ctx.cache, visibility, key, bytes).await;
                    return Ok(Arc::new(outboard));
                }
                Err(error) => attempts.failed(source, error)?,
            }
        }
        Err(attempts.exhausted())
    }

    /// Fetch ranges, verifying them when there is an outboard.
    async fn fetch_ranges(
        &self,
        ranges: &[Range<u64>],
        outboard: Option<Arc<VerifiedOutboard>>,
    ) -> Result<Vec<Bytes>> {
        let aligned =
            ranges
                .iter()
                .filter(|range| !range.is_empty())
                .map(|range| match &outboard {
                    Some(outboard) => outboard.align(range.clone()),
                    None => range.clone(),
                });
        let wanted: Vec<_> = coalesce(aligned.collect())
            .into_iter()
            .flat_map(segments)
            .collect();
        let fetches: Vec<_> = wanted
            .iter()
            .map(|range| self.clone().fetch_segment(range.clone(), outboard.clone()))
            .collect();
        let fetched: Vec<Bytes> = stream::iter(fetches)
            .buffered(self.inner().ctx.concurrency)
            .try_collect()
            .await?;
        Ok(ranges
            .iter()
            .map(|range| assemble(range, &wanted, &fetched))
            .collect())
    }

    /// Fetch one piece from the first source that serves it correctly.
    async fn fetch_segment(
        self,
        range: Range<u64>,
        outboard: Option<Arc<VerifiedOutboard>>,
    ) -> Result<Bytes> {
        let inner = self.inner();
        let mut attempts = Attempts::new(&inner.sources, &inner.problems, &self.entry().path);
        while let Some(source) = attempts.next() {
            if outboard.is_none() && source.is_corrupt() {
                // Nothing would catch it lying again.
                continue;
            }
            let checked = match self
                .fetch(source, Part::Data, Get::Range(range.clone()))
                .await
            {
                Ok(bytes) => match &outboard {
                    Some(outboard) => outboard.verify(range.start, &bytes).map(|()| bytes),
                    None => Ok(bytes),
                },
                Err(error) => Err(error),
            };
            match checked {
                Ok(bytes) => return Ok(bytes),
                Err(error) => attempts.failed(source, error)?,
            }
        }
        Err(attempts.exhausted())
    }
}

/// Keep verified bytes. A cache that cannot be written to must not fail a read.
pub(crate) async fn store(
    cache: &Option<Cache>,
    visibility: Visibility,
    key: CacheKey,
    bytes: Bytes,
) {
    let Some(cache) = cache.clone() else { return };
    let stored = blocking(move || cache.store(visibility, &key, &bytes).map(drop)).await;
    if let Err(error) = stored {
        tracing::warn!(%error, "could not write to the cache");
    }
}

/// Cut a range into pieces of at most [`SEGMENT`] bytes. Pieces of an aligned range are aligned.
pub(crate) fn segments(range: Range<u64>) -> impl Iterator<Item = Range<u64>> {
    let end = range.end;
    range
        .step_by(SEGMENT as usize)
        .map(move |start| start..end.min(start.saturating_add(SEGMENT)))
}

/// Merge ranges that overlap or nearly touch.
fn coalesce(mut ranges: Vec<Range<u64>>) -> Vec<Range<u64>> {
    ranges.sort_by_key(|range| range.start);
    let mut merged: Vec<Range<u64>> = Vec::with_capacity(ranges.len());
    for range in ranges {
        match merged.last_mut() {
            Some(last) if range.start <= last.end.saturating_add(COALESCE_GAP) => {
                last.end = last.end.max(range.end);
            }
            _ => merged.push(range),
        }
    }
    merged
}

/// Take `range` out of fetched pieces, which are sorted and together cover it.
fn assemble(range: &Range<u64>, pieces: &[Range<u64>], bytes: &[Bytes]) -> Bytes {
    let first = pieces.partition_point(|piece| piece.end <= range.start);
    let part = |index: usize| {
        let piece = &pieces[index];
        let start = range.start.max(piece.start) - piece.start;
        let end = range.end.min(piece.end) - piece.start;
        bytes[index].slice(start as usize..end as usize)
    };
    if range.is_empty() {
        return Bytes::new();
    }
    if range.end <= pieces[first].end {
        return part(first);
    }
    let mut joined = BytesMut::with_capacity((range.end - range.start) as usize);
    (first..pieces.len())
        .take_while(|index| pieces[*index].start < range.end)
        .for_each(|index| joined.extend_from_slice(&part(index)));
    joined.freeze()
}

async fn read_local(file: Arc<File>, ranges: Vec<Range<u64>>) -> Result<Vec<Bytes>> {
    blocking(move || {
        ranges
            .into_iter()
            .map(|range| {
                let length = usize::try_from(range.end - range.start)
                    .map_err(|_| Error::Unsupported("the range does not fit in memory".into()))?;
                let mut buffer = vec![0; length];
                file.read_exact_at(range.start, &mut buffer)?;
                Ok(buffer.into())
            })
            .collect()
    })
    .await
}

/// A file being filled by parallel writes.
///
/// A write runs on another thread and finishes even if the download that started it is given up.
/// [`settle`](Self::settle) waits for such stragglers, so that they cannot overwrite what a later
/// attempt wrote.
#[derive(Clone)]
struct Target {
    file: Arc<File>,
    writing: Arc<RwLock<()>>,
    progress: Arc<dyn Progress>,
}

impl Target {
    fn new(file: Arc<File>, progress: Arc<dyn Progress>) -> Self {
        Self {
            file,
            writing: Arc::default(),
            progress,
        }
    }

    async fn write(&self, offset: u64, bytes: Bytes) -> Result<()> {
        let guard = self.writing.clone().read_owned().await;
        self.progress.advance(bytes.len() as i64);
        let file = self.file.clone();
        blocking(move || {
            let _guard = guard;
            // Writing by position needs no cursor, but the trait asks for `&mut`.
            file.try_clone()?.write_all_at(offset, &bytes)?;
            Ok(())
        })
        .await
    }

    async fn settle(&self) {
        drop(self.writing.write().await);
    }

    async fn sha256(&self) -> Result<Sha256> {
        self.settle().await;
        let file = self.file.clone();
        blocking(move || Ok(Sha256::of_reader(positioned_io::Cursor::new(&*file))?)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_cover_a_range() {
        assert_eq!(segments(0..0).count(), 0);
        assert!(segments(5..SEGMENT).eq(std::iter::once(5..SEGMENT)));
        let cut: Vec<_> = segments(0..SEGMENT * 2 + 1).collect();
        assert_eq!(
            cut,
            [
                0..SEGMENT,
                SEGMENT..SEGMENT * 2,
                SEGMENT * 2..SEGMENT * 2 + 1
            ]
        );
    }

    #[test]
    fn coalesce_and_assemble() {
        let data = Bytes::from(crate::testing::sample(2_000_000));
        let asked = [
            1_900_000..1_900_010,
            5..10,
            7..200_000,
            3..3,
            0..2,
            1_000_000..1_100_000,
        ];
        let wanted = coalesce(asked.iter().filter(|r| !r.is_empty()).cloned().collect());
        assert_eq!(
            wanted,
            [0..200_000, 1_000_000..1_100_000, 1_900_000..1_900_010]
        );
        // Cut finer than the real segment size to exercise joining.
        let pieces: Vec<Range<u64>> = wanted
            .into_iter()
            .flat_map(|r| {
                let end = r.end;
                r.step_by(1000)
                    .map(move |start| start..end.min(start + 1000))
            })
            .collect();
        let bytes: Vec<_> = pieces
            .iter()
            .map(|r| data.slice(r.start as usize..r.end as usize))
            .collect();
        for range in asked {
            assert_eq!(
                assemble(&range, &pieces, &bytes),
                data.slice(range.start as usize..range.end as usize)
            );
        }
    }
}
