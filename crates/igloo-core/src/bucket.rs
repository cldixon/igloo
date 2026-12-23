//! Working on an S3 bucket with the caller's own credentials: publishing files that a pipeline
//! already wrote there, without moving them, and copying a dataset to a mirror.
//!
//! Credentials come from the environment (`AWS_ACCESS_KEY_ID`…), from the profile named by
//! `AWS_PROFILE` in `~/.aws` (keys only: for SSO, run `aws configure export-credentials`), or from
//! the role of the machine this runs on.

use std::{
    collections::HashMap,
    fmt,
    io::Read,
    ops::Range,
    path::{Path as FilePath, PathBuf},
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use bytes::Bytes;
use chrono::{DateTime, Utc};
use futures::{FutureExt, StreamExt, TryStreamExt, future::BoxFuture, stream};
use object_store::{
    ObjectStore, ObjectStoreExt, PutPayload,
    aws::{AmazonS3, AmazonS3Builder},
    path::Path,
};
use parquet::{
    arrow::async_reader::MetadataFetch, errors::ParquetError, file::metadata::ParquetMetaDataReader,
};
use positioned_io::ReadAt;
use serde::Serialize;

use crate::client::Client;
use crate::error::{Error, Result};
use crate::hash::{blocking, hash_file};
use crate::manifest::{FileEntry, Format, manifest_key, manifest_ref};
use crate::name::Slug;
use crate::progress::{Progress, Stage};
use crate::publish::measure::{self, Measured};
use crate::publish::planning::{entry, manifest, same_files};
use crate::publish::{Details, InstanceClient, Published, Target, UploadObject, WhoAmI};
use crate::read::Dataset;
use crate::record::{ManifestRef, Timestamp};

/// Igloo's own objects below a location root.
const IGLOO_PREFIX: &str = "igloo/v1/";
/// How far this computer's clock may be off when deciding that an object is older than a version.
const CLOCK_SLACK: Duration = Duration::from_secs(600);

/// `s3://bucket/prefix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BucketUrl {
    pub bucket: String,
    /// Without slashes at either end. Empty for the whole bucket.
    pub prefix: String,
}

impl FromStr for BucketUrl {
    type Err = Error;
    fn from_str(url: &str) -> Result<Self> {
        let invalid = || Error::InvalidUrl {
            url: url.into(),
            reason: "expected s3://bucket or s3://bucket/prefix".into(),
        };
        let rest = url.strip_prefix("s3://").ok_or_else(invalid)?;
        let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
        let valid = !bucket.is_empty()
            && bucket
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'));
        if !valid {
            return Err(invalid());
        }
        Ok(Self {
            bucket: bucket.into(),
            prefix: prefix.trim_matches('/').into(),
        })
    }
}

impl fmt::Display for BucketUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "s3://{}", self.bucket)?;
        if self.prefix.is_empty() {
            Ok(())
        } else {
            write!(f, "/{}", self.prefix)
        }
    }
}

/// How to reach a bucket. Default: AWS, or `AWS_ENDPOINT_URL`.
#[derive(Debug, Clone, Default)]
pub struct BucketOptions {
    /// For stores other than AWS S3.
    pub endpoint: Option<String>,
    pub region: Option<String>,
}

/// A bucket opened with the caller's credentials.
#[derive(Clone)]
pub struct Bucket {
    store: Arc<AmazonS3>,
    name: String,
    aws: bool,
}

impl fmt::Debug for Bucket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Bucket({})", self.name)
    }
}

fn store_error(error: object_store::Error) -> Error {
    use object_store::Error as E;
    let message = error.to_string();
    if message.contains("169.254.169.254") {
        // The last resort for credentials: asking the machine for its role.
        return no_credentials();
    }
    let hint = match &error {
        E::Unauthenticated { .. } | E::PermissionDenied { .. } => {
            " (check your AWS credentials and what they allow)"
        }
        _ => "",
    };
    Error::Io(std::io::Error::other(format!("{message}{hint}")))
}

fn no_credentials() -> Error {
    Error::SignIn(
        "no AWS credentials found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or \
         AWS_PROFILE for a profile with keys (for SSO, run `aws configure export-credentials \
         --format env` first)"
            .into(),
    )
}

fn object_path(key: &str) -> Result<Path> {
    Path::parse(key)
        .map_err(|e| Error::Unsupported(format!("the object {key:?} cannot be addressed: {e}")))
}

fn below(root: &str, key: &str) -> String {
    if root.is_empty() {
        key.into()
    } else {
        format!("{root}/{key}")
    }
}

/// Keys of one section of an AWS configuration file.
fn profile_section(text: &str, names: &[&str]) -> HashMap<String, String> {
    let mut inside = false;
    let mut found = HashMap::new();
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            inside = names.contains(&name.trim());
        } else if inside
            && !line.starts_with(['#', ';'])
            && let Some((key, value)) = line.split_once('=')
        {
            found.insert(key.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    found
}

/// The chosen profile of `~/.aws/config` and `~/.aws/credentials`.
fn profile() -> HashMap<String, String> {
    let var = |name| {
        std::env::var(name)
            .ok()
            .filter(|value: &String| !value.is_empty())
    };
    let name = var("AWS_PROFILE").unwrap_or_else(|| "default".into());
    let home = dirs::home_dir().unwrap_or_default().join(".aws");
    let read = |variable, file| {
        let path = var(variable).map_or_else(|| home.join(file), PathBuf::from);
        std::fs::read_to_string(path).unwrap_or_default()
    };
    let long = format!("profile {name}");
    let mut found = profile_section(&read("AWS_CONFIG_FILE", "config"), &[&long, &name]);
    let credentials = read("AWS_SHARED_CREDENTIALS_FILE", "credentials");
    found.extend(profile_section(&credentials, &[&name]));
    found
}

impl Bucket {
    pub async fn open(name: &str, options: &BucketOptions) -> Result<Self> {
        let var = |name| {
            std::env::var(name)
                .ok()
                .filter(|value: &String| !value.is_empty())
        };
        let profile = blocking(|| Ok(profile())).await?;
        let endpoint = options
            .endpoint
            .clone()
            .or_else(|| var("AWS_ENDPOINT_URL_S3"))
            .or_else(|| var("AWS_ENDPOINT_URL"))
            .or_else(|| profile.get("endpoint_url").cloned());
        let aws = endpoint.as_ref().is_none_or(|endpoint| {
            url::Url::parse(endpoint)
                .ok()
                .and_then(|url| url.host_str().map(|host| host.ends_with(".amazonaws.com")))
                .unwrap_or(false)
        });
        let mut region = options
            .region
            .clone()
            .or_else(|| var("AWS_REGION"))
            .or_else(|| var("AWS_DEFAULT_REGION"))
            .or_else(|| profile.get("region").cloned());
        if region.is_none() {
            region = Some(if endpoint.is_some() {
                "auto".into()
            } else {
                object_store::aws::resolve_bucket_region(name, &Default::default())
                    .await
                    .map_err(store_error)?
            });
        }

        let mut builder = AmazonS3Builder::from_env()
            .with_bucket_name(name)
            .with_region(region.unwrap_or_default());
        if let Some(endpoint) = &endpoint {
            builder = builder
                .with_allow_http(endpoint.starts_with("http://"))
                .with_endpoint(endpoint);
        }
        let static_keys = var("AWS_ACCESS_KEY_ID").is_some();
        let ambient = [
            "AWS_WEB_IDENTITY_TOKEN_FILE",
            "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
            "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        ]
        .into_iter()
        .any(|name| var(name).is_some());
        if !static_keys {
            if let (Some(id), Some(secret)) = (
                profile.get("aws_access_key_id"),
                profile.get("aws_secret_access_key"),
            ) {
                builder = builder
                    .with_access_key_id(id)
                    .with_secret_access_key(secret);
                if let Some(token) = profile.get("aws_session_token") {
                    builder = builder.with_token(token);
                }
            } else if !ambient && !on_a_cloud_machine().await {
                return Err(no_credentials());
            }
        }
        Ok(Self {
            store: Arc::new(builder.build().map_err(store_error)?),
            name: name.into(),
            aws,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether this is AWS S3, which charges for every byte read from outside its region.
    pub fn is_aws(&self) -> bool {
        self.aws
    }

    async fn head(&self, key: &str) -> Result<Option<object_store::ObjectMeta>> {
        match self.store.head(&object_path(key)?).await {
            Ok(meta) => Ok(Some(meta)),
            Err(object_store::Error::NotFound { .. }) => Ok(None),
            Err(error) => Err(store_error(error)),
        }
    }

    async fn put(&self, key: &str, bytes: Bytes) -> Result<()> {
        self.store
            .put(&object_path(key)?, PutPayload::from_bytes(bytes))
            .await
            .map(drop)
            .map_err(store_error)
    }

    /// Every object below a prefix, or the one object with that key.
    async fn list(&self, prefix: &str) -> Result<Vec<object_store::ObjectMeta>> {
        let path = (!prefix.is_empty())
            .then(|| object_path(prefix))
            .transpose()?;
        let mut found: Vec<_> = self
            .store
            .list(path.as_ref())
            .try_collect()
            .await
            .map_err(store_error)?;
        if found.is_empty()
            && !prefix.is_empty()
            && let Some(meta) = self.head(prefix).await?
        {
            found.push(meta);
        }
        // "Directories" that some tools create.
        found.retain(|meta| !(meta.size == 0 && meta.location.as_ref().ends_with('/')));
        Ok(found)
    }

    /// The folder that is the root of the instance's location, if the instance says where that is;
    /// older ones do not. Fails if it is in another bucket.
    pub fn root_of(&self, who: &WhoAmI) -> Result<Option<String>> {
        let Some(root) = &who.root else {
            return Ok(None);
        };
        let prefix = root.prefix.trim_matches('/').to_owned();
        if root.bucket == self.name {
            return Ok(Some(prefix));
        }
        let place = BucketUrl {
            bucket: root.bucket.clone(),
            prefix,
        };
        Err(Error::Unsupported(format!(
            "this instance keeps its files in {place}, not in s3://{}. Only files that are there \
             can be published in place; publish others from a copy on this computer",
            self.name
        )))
    }

    /// Which folder above `prefix` is the root of the instance's location, going by where Igloo's
    /// own objects are. The bucket itself when there are none yet.
    pub async fn find_root(&self, prefix: &str, previous: Option<ManifestRef>) -> Result<String> {
        let mut roots = vec![String::new()];
        for (at, _) in prefix.match_indices('/') {
            roots.push(prefix[..at].into());
        }
        if !prefix.is_empty() {
            roots.push(prefix.into());
        }
        for root in roots {
            let found = match previous {
                Some(previous) => self
                    .head(&below(&root, &manifest_key(&previous.sha256)))
                    .await?
                    .is_some(),
                None => {
                    let path = object_path(&below(&root, IGLOO_PREFIX.trim_end_matches('/')))?;
                    let first = self.store.list(Some(&path)).next().await;
                    first.transpose().map_err(store_error)?.is_some()
                }
            };
            if found {
                return Ok(root);
            }
        }
        Ok(String::new())
    }
}

/// Whether the metadata service that hands out role credentials is there at all. Asking it on
/// another computer would hang for a long time.
async fn on_a_cloud_machine() -> bool {
    let connect = blocking(|| {
        let address = ([169, 254, 169, 254], 80).into();
        Ok(std::net::TcpStream::connect_timeout(
            &address,
            Duration::from_secs(1),
        )?)
    });
    connect.await.is_ok()
}

/// Files of a bucket about to be published where they are.
#[derive(Debug, Clone)]
pub struct BucketPlan {
    /// The location root, without slashes at either end.
    pub root: String,
    pub files: Vec<BucketFile>,
    started: DateTime<Utc>,
}

/// One object of a [`BucketPlan`].
#[derive(Debug, Clone)]
pub struct BucketFile {
    /// What people will see.
    pub path: String,
    /// Relative to the root.
    pub key: String,
    pub size: u64,
    etag: Option<String>,
    /// Known without reading the object when an earlier version already has it unchanged.
    pub entry: Option<FileEntry>,
    pub reused: bool,
    /// Why a file that looked like a table is published as just a file.
    pub problem: Option<String>,
    outboard: Vec<u8>,
}

/// Totals of a [`BucketPlan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketPlanSummary {
    pub files: u64,
    pub bytes: u64,
    /// Files that have to be read from the bucket to hash and measure them.
    pub read_files: u64,
    pub read_bytes: u64,
    pub reused_files: u64,
}

impl BucketPlan {
    /// List what is below `source`. Reads no file.
    ///
    /// An object that has not been written to since the previous version was made is taken over
    /// from its manifest, unless `rehash` is set.
    pub async fn list(
        bucket: &Bucket,
        source: &BucketUrl,
        root: &str,
        previous: Option<&crate::Manifest>,
        rehash: bool,
    ) -> Result<Self> {
        let started = Utc::now();
        let root = root.trim_matches('/');
        let inside = |prefix: &str| {
            root.is_empty() || prefix == root || prefix.starts_with(&format!("{root}/"))
        };
        if !inside(&source.prefix) {
            return Err(Error::Unsupported(format!(
                "{source} is not inside the instance's folder s3://{}/{root}, so the instance \
                 cannot serve it",
                bucket.name
            )));
        }
        let old: HashMap<_, _> = previous
            .iter()
            .flat_map(|manifest| &manifest.files)
            .map(|file| (file.key.as_str(), file))
            .collect();
        let made = previous.map(|manifest| manifest.created_at.to_datetime().with_timezone(&Utc));
        let own = below(root, IGLOO_PREFIX);
        let mut files = Vec::new();
        for meta in bucket.list(&source.prefix).await? {
            let full = meta.location.as_ref();
            if full.starts_with(&own) {
                continue;
            }
            let path = match full.strip_prefix(&source.prefix) {
                Some("") | None => full.rsplit('/').next().unwrap_or(full),
                Some(rest) => rest.trim_start_matches('/'),
            };
            let key = full
                .strip_prefix(root)
                .unwrap_or(full)
                .trim_start_matches('/');
            let unchanged = |file: &&&FileEntry| {
                !rehash
                    && file.size == meta.size
                    && made.is_some_and(|made| meta.last_modified + CLOCK_SLACK < made)
            };
            let entry = old.get(key).filter(unchanged).map(|file| FileEntry {
                path: path.into(),
                ..(*file).clone()
            });
            files.push(BucketFile {
                path: path.into(),
                key: key.into(),
                size: meta.size,
                etag: meta.e_tag.clone(),
                reused: entry.is_some(),
                entry,
                problem: None,
                outboard: Vec::new(),
            });
        }
        if files.is_empty() {
            return Err(Error::Unsupported(format!(
                "there are no files in {source}"
            )));
        }
        files.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        Ok(Self {
            root: root.into(),
            files,
            started,
        })
    }

    pub fn summary(&self) -> BucketPlanSummary {
        let mut summary = BucketPlanSummary::default();
        for file in &self.files {
            summary.files += 1;
            summary.bytes += file.size;
            if file.entry.is_some() {
                summary.reused_files += u64::from(file.reused);
            } else {
                summary.read_files += 1;
                summary.read_bytes += file.size;
            }
        }
        summary
    }

    /// Read, hash and measure every file that is not known yet.
    pub async fn measure(&mut self, bucket: &Bucket, progress: Arc<dyn Progress>) -> Result<()> {
        progress.start(Stage::Hashing, self.summary().read_bytes);
        let root = self.root.clone();
        let unknown = self.files.iter_mut().filter(|file| file.entry.is_none());
        let reads: Vec<_> = unknown
            .map(|file| examine(bucket, &root, file, progress.clone()))
            .collect();
        let result: Result<()> = stream::iter(reads)
            .buffer_unordered(4)
            .try_collect::<()>()
            .await;
        progress.finish();
        result
    }

    /// Whether this is exactly what `previous` already is. Only known after measuring.
    pub fn is_same_as(&self, previous: &crate::Manifest) -> bool {
        let entries: Option<Vec<_>> = self.files.iter().map(|file| file.entry.as_ref()).collect();
        entries.is_some_and(|entries| same_files(entries.into_iter(), previous))
    }

    /// Fail if any file was written to since it was listed.
    async fn check_unchanged(&self, bucket: &Bucket, source: &BucketUrl) -> Result<()> {
        let now: HashMap<_, _> = bucket
            .list(&source.prefix)
            .await?
            .into_iter()
            .map(|meta| (meta.location.to_string(), (meta.size, meta.e_tag)))
            .collect();
        for file in &self.files {
            if now.get(&below(&self.root, &file.key)) != Some(&(file.size, file.etag.clone())) {
                return Err(Error::verification(
                    &file.path,
                    "it changed while it was being published; run the command again",
                ));
            }
        }
        Ok(())
    }
}

async fn examine(
    bucket: &Bucket,
    root: &str,
    file: &mut BucketFile,
    progress: Arc<dyn Progress>,
) -> Result<()> {
    let location = object_path(&below(root, &file.key))?;
    let mut tries = 0;
    let (hashes, mut measured) = loop {
        tries += 1;
        let result = read_once(bucket, &location, file, progress.clone()).await;
        match result {
            Ok(done) => break done,
            Err((error, read)) if tries < 3 => {
                progress.advance(-(read as i64));
                progress.note(&format!("{}: {error}; trying again", file.path));
            }
            Err((error, _)) => return Err(error),
        }
    };
    let parquet = measured.format == Some(Format::Parquet);
    if parquet {
        let fetch = Footer {
            store: bucket.store.clone(),
            location,
        };
        let reader = ParquetMetaDataReader::new().with_prefetch_hint(Some(64 * 1024));
        measured = match reader.load_and_finish(fetch, file.size).await {
            Ok(metadata) => measure::parquet(&metadata),
            Err(error) => Measured::just_a_file(Format::Parquet, error),
        };
    }
    let (entry, outboard) = entry(file.path.clone(), file.key.clone(), hashes, &measured);
    file.entry = Some(entry);
    file.outboard = outboard;
    file.problem = measured.problem;
    Ok(())
}

struct Footer {
    store: Arc<AmazonS3>,
    location: Path,
}

impl MetadataFetch for Footer {
    fn fetch(&mut self, range: Range<u64>) -> BoxFuture<'_, parquet::errors::Result<Bytes>> {
        async move {
            self.store
                .get_range(&self.location, range)
                .await
                .map_err(|e| ParquetError::External(Box::new(e)))
        }
        .boxed()
    }
}

/// Stream an object through the hashers. For Parquet, the result only names the format. On
/// failure, also says how much was read.
async fn read_once(
    bucket: &Bucket,
    location: &Path,
    file: &BucketFile,
    progress: Arc<dyn Progress>,
) -> Result<(crate::hash::FileHashes, Measured), (Error, u64)> {
    let got = bucket
        .store
        .get(location)
        .await
        .map_err(|e| (store_error(e), 0))?;
    if got.meta.size != file.size || got.meta.e_tag != file.etag {
        let changed = Error::verification(&file.path, "it changed while it was being published");
        return Err((changed, 0));
    }
    let mut chunks = got.into_stream();
    let (send, receive) = tokio::sync::mpsc::channel::<std::io::Result<Bytes>>(16);
    let (path, size) = (file.path.clone(), file.size);
    let hashing = tokio::task::spawn_blocking(move || {
        let mut reader = Chunks {
            receive,
            current: Bytes::new(),
        };
        let mut head = Vec::new();
        reader.by_ref().take(8).read_to_end(&mut head)?;
        let format = measure::detect(&path, &head);
        let whole = std::io::Cursor::new(head).chain(reader);
        let (hashes, mut measured) = measure::hash_and_measure(whole, size, format)?;
        if format == Some(Format::Parquet) {
            measured.format = format;
        }
        std::io::Result::Ok((hashes, measured))
    });
    let mut read = 0;
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(std::io::Error::other);
        let failed = chunk.is_err();
        if let Ok(chunk) = &chunk {
            read += chunk.len() as u64;
            progress.advance(chunk.len() as i64);
        }
        if send.send(chunk).await.is_err() || failed {
            break;
        }
    }
    drop(send);
    match hashing.await {
        Ok(Ok(done)) => Ok(done),
        Ok(Err(error)) => Err((error.into(), read)),
        Err(error) => Err((std::io::Error::other(error).into(), read)),
    }
}

/// Chunks that arrive on a channel, as a blocking reader.
struct Chunks {
    receive: tokio::sync::mpsc::Receiver<std::io::Result<Bytes>>,
    current: Bytes,
}

impl Read for Chunks {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        while self.current.is_empty() {
            match self.receive.blocking_recv() {
                Some(chunk) => self.current = chunk?,
                None => return Ok(0),
            }
        }
        let n = buffer.len().min(self.current.len());
        buffer[..n].copy_from_slice(&self.current.split_to(n));
        Ok(n)
    }
}

impl InstanceClient {
    /// Publish files that are already in the instance's bucket. Writes outboards and the manifest
    /// with the caller's credentials and moves nothing.
    #[allow(clippy::too_many_arguments)]
    pub async fn publish_bucket(
        &self,
        client: Option<&Client>,
        target: &mut Target,
        bucket: &Bucket,
        source: &BucketUrl,
        plan: &mut BucketPlan,
        details: &Details,
        progress: Arc<dyn Progress>,
    ) -> Result<Published> {
        details.validate()?;
        plan.measure(bucket, progress).await?;
        let plan = &*plan;
        plan.check_unchanged(bucket, source).await?;
        let entries: Vec<_> = plan.files.iter().filter_map(|f| f.entry.as_ref()).collect();
        let outboards = plan.files.iter().filter(|file| !file.outboard.is_empty());
        let sent = outboards.clone().map(|file| file.outboard.len() as u64);
        let sent = sent.sum();
        let (owner, dataset) = (target.owner().clone(), target.dataset.clone());
        let (owner, dataset, entries) = (&owner, &dataset, &entries);
        let build = |version: u64, retry: bool| {
            let puts: Vec<_> = outboards
                .clone()
                .filter_map(|file| {
                    let outboard = file.entry.as_ref()?.outboard.as_ref()?;
                    let key = below(&plan.root, &outboard.key);
                    let bytes = Bytes::from(file.outboard.clone());
                    Some(async move { bucket.put(&key, bytes).await }.boxed())
                })
                .collect();
            async move {
                // Dated when the files were listed, so that anything written later is read again
                // next time.
                let started = Timestamp::from(plan.started);
                let files = entries.iter().copied();
                let bytes = manifest(owner, dataset, version, started, files).to_bytes()?;
                let reference = manifest_ref(&bytes);
                let key = below(&plan.root, &manifest_key(&reference.sha256));
                bucket.put(&key, bytes.clone().into()).await?;
                if !retry {
                    self.check_same_bucket(dataset, bucket, plan, reference)
                        .await?;
                    stream::iter(puts)
                        .buffer_unordered(8)
                        .try_collect::<()>()
                        .await?;
                }
                Ok(bytes)
            }
            .boxed()
        };
        self.publish_built(client, target, details, sent, build)
            .await
    }

    /// An older instance does not say which bucket it reads, and another provider may have a bucket
    /// of the same name. So ask whether it sees the manifest that was
    /// just written.
    async fn check_same_bucket(
        &self,
        dataset: &Slug,
        bucket: &Bucket,
        plan: &BucketPlan,
        reference: ManifestRef,
    ) -> Result<()> {
        let object = UploadObject::Manifest {
            sha256: reference.sha256,
            size: reference.size,
        };
        match self.uploads(dataset, vec![object]).await {
            Ok(answers) if answers.iter().all(|answer| answer.exists) => Ok(()),
            // A read-only instance answers no questions about uploads. Publishing will tell.
            Err(Error::ReadOnly | Error::UploadsOff(_)) => Ok(()),
            Err(error) => Err(error),
            Ok(_) => {
                let root = BucketUrl {
                    bucket: bucket.name.clone(),
                    prefix: plan.root.clone(),
                };
                Err(Error::Unsupported(format!(
                    "the instance at {} does not see the manifest that was just written below \
                     {root}. It uses another bucket, or another folder of it (its \
                     IGLOO_S3_PREFIX setting). Publish from the instance's own bucket, and give \
                     its folder with --root if it has one.",
                    self.origin().origin().ascii_serialization()
                )))
            }
        }
    }
}

/// What a mirror got.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mirrored {
    pub copied_files: u64,
    pub copied_bytes: u64,
    /// Files the mirror had already.
    pub present_files: u64,
}

/// Copy one version of a dataset to another root, under the same keys. Every byte is checked
/// against the manifest on the way. The manifest is written last, so a mirror never announces
/// files it does not have.
pub async fn mirror(
    dataset: &Dataset,
    bucket: &Bucket,
    root: &str,
    progress: Arc<dyn Progress>,
) -> Result<Mirrored> {
    let root = root.trim_matches('/');
    let total = dataset.files().iter().map(|file| file.size).sum();
    progress.start(Stage::Downloading, total);
    let copies: Vec<_> = dataset
        .files()
        .iter()
        .map(|file| copy(dataset, file, bucket, root, progress.clone()))
        .collect();
    let copied: Result<Vec<Option<u64>>> =
        stream::iter(copies).buffer_unordered(4).try_collect().await;
    progress.finish();
    let copied = copied?;
    let reference = dataset.manifest_ref();
    let key = below(root, &manifest_key(&reference.sha256));
    bucket.put(&key, dataset.manifest_bytes().clone()).await?;
    let copied_files = copied.iter().flatten().count() as u64;
    Ok(Mirrored {
        copied_files,
        copied_bytes: copied.iter().flatten().sum(),
        present_files: copied.len() as u64 - copied_files,
    })
}

/// Returns the bytes copied, or `None` if the file was there already.
async fn copy(
    dataset: &Dataset,
    file: &FileEntry,
    bucket: &Bucket,
    root: &str,
    progress: Arc<dyn Progress>,
) -> Result<Option<u64>> {
    let key = below(root, &file.key);
    let outboard = file
        .partial()
        .map(|(root, outboard)| (root, outboard.key.clone()));
    // Only a key made from the hash says what it holds.
    let addressed = file.key == crate::manifest::blob_key(&file.sha256);
    let is_there = async |key: &str, size: u64| -> Result<bool> {
        Ok(bucket
            .head(key)
            .await?
            .is_some_and(|meta| meta.size == size))
    };
    if addressed && is_there(&key, file.size).await? {
        let complete = match (&outboard, &file.outboard) {
            (Some((_, key)), Some(reference)) => {
                is_there(&below(root, key), reference.size).await?
            }
            _ => true,
        };
        if complete {
            progress.advance(file.size as i64);
            return Ok(None);
        }
    }
    let dir = blocking(|| Ok(tempfile::tempdir()?)).await?;
    let local = dir.path().join("file");
    // Checked against its sha256.
    dataset.open(&file.path)?.download_to(&local).await?;
    if let Some((expected, outboard_key)) = outboard {
        let hashes = hash_file(&local).await?;
        if hashes.blake3 != expected {
            return Err(Error::verification(
                &file.path,
                "the manifest's blake3 does not match its sha256",
            ));
        }
        bucket
            .put(&below(root, &outboard_key), hashes.outboard.into())
            .await?;
    }
    put_file(bucket, &key, &local, file.size).await?;
    progress.advance(file.size as i64);
    Ok(Some(file.size))
}

/// Signed with the payload's hash, so the store refuses parts that were damaged on the way.
async fn put_file(bucket: &Bucket, key: &str, local: &FilePath, size: u64) -> Result<()> {
    const PART: u64 = 16 * 1024 * 1024;
    let file = Arc::new(std::fs::File::open(local)?);
    let read = |range: Range<u64>| {
        let file = file.clone();
        blocking(move || {
            let mut bytes = vec![0; (range.end - range.start) as usize];
            file.read_exact_at(range.start, &mut bytes)?;
            Ok(Bytes::from(bytes))
        })
    };
    if size <= PART {
        return bucket.put(key, read(0..size).await?).await;
    }
    // S3 takes at most 10,000 parts.
    let part = PART.max(size.div_ceil(9_000));
    let mut upload = bucket
        .store
        .put_multipart(&object_path(key)?)
        .await
        .map_err(store_error)?;
    let result = async {
        let mut start = 0;
        while start < size {
            // A few at a time, to bound memory.
            let mut parts = Vec::new();
            while start < size && parts.len() < 4 {
                let end = size.min(start + part);
                parts.push(upload.put_part(PutPayload::from_bytes(read(start..end).await?)));
                start = end;
            }
            futures::future::try_join_all(parts)
                .await
                .map_err(store_error)?;
        }
        upload.complete().await.map_err(store_error)
    }
    .await;
    if result.is_err() {
        let _ = upload.abort().await;
    }
    result.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_urls() {
        let parse = |url: &str| url.parse::<BucketUrl>();
        let url = parse("s3://data/exports/2026/").unwrap();
        assert_eq!((&*url.bucket, &*url.prefix), ("data", "exports/2026"));
        assert_eq!(url.to_string(), "s3://data/exports/2026");
        assert_eq!(parse("s3://data").unwrap().prefix, "");
        for bad in ["data/x", "s3://", "s3:///x", "https://a.com", "s3://a b/c"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn aws_profiles() {
        let text =
            "[default]\naws_access_key_id = A\n# x = y\n\n[profile work]\nregion=eu-west-1\n";
        assert_eq!(
            profile_section(text, &["default"])["aws_access_key_id"],
            "A"
        );
        let work = profile_section(text, &["profile work", "work"]);
        assert_eq!((work.len(), work["region"].as_str()), (1, "eu-west-1"));
    }
}
