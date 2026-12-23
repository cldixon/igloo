//! The entry point: turn a name into a [`Dataset`].

use std::{path::PathBuf, sync::Arc};

use bytes::Bytes;
use futures::{StreamExt, TryStreamExt, future::join, stream};
use url::Url;

use crate::cache::{Cache, CacheKey, Visibility};
use crate::error::{Error, Result};
use crate::hash::{Sha256, blocking};
use crate::http::{Http, RetryPolicy, Transfer, loopback_from_env};
use crate::identity::{AtProto, DidDocument, HttpAtProto, IdentityConfig, Session, resolve_handle};
use crate::index::PrivateIndex;
use crate::location::{FileSelection, GateClient, LinksRequest, Source};
use crate::manifest::{MAX_MANIFEST_BYTES, Manifest};
use crate::name::{Authority, Did, Handle, Name, Ref, Slug};
use crate::read::{Attempts, Dataset, Inner, Problems, ReadContext, store};
use crate::record::{
    DATASET_COLLECTION, DatasetRecord, INSTANCE_COLLECTION, InstanceRecord, Location, ManifestRef,
    Record, VERSION_COLLECTION, VersionRecord, version_rkey,
};
use crate::site::DatasetSummary;

/// Configures a [`Client`]. Everything has a default.
pub struct ClientBuilder {
    identity: IdentityConfig,
    atproto: Option<Arc<dyn AtProto>>,
    session: Option<Arc<dyn Session>>,
    cache_dir: Option<PathBuf>,
    cache: bool,
    cache_downloads: bool,
    retry: RetryPolicy,
    allow_loopback: bool,
    concurrency: usize,
    whole_file_limit: u64,
}

impl Default for ClientBuilder {
    fn default() -> Self {
        Self {
            identity: IdentityConfig::from_env(),
            atproto: None,
            session: None,
            cache_dir: None,
            cache: true,
            cache_downloads: true,
            retry: RetryPolicy::default(),
            allow_loopback: loopback_from_env(),
            concurrency: 8,
            whole_file_limit: 256 * 1024 * 1024,
        }
    }
}

impl ClientBuilder {
    /// Where to look identities up. Default: the public network, or the `IGLOO_*` variables.
    pub fn identity(mut self, config: IdentityConfig) -> Self {
        self.identity = config;
        self
    }

    /// Replace the AT Protocol implementation altogether.
    pub fn atproto(mut self, atproto: Arc<dyn AtProto>) -> Self {
        self.atproto = Some(atproto);
        self
    }

    /// Act for a signed-in account, which can open private datasets shared with it.
    pub fn session(mut self, session: Arc<dyn Session>) -> Self {
        self.session = Some(session);
        self
    }

    /// Default: `IGLOO_CACHE_DIR`, or `igloo` in the platform's cache directory.
    pub fn cache_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.cache_dir = Some(dir.into());
        self
    }

    /// Keep nothing on disk between runs.
    pub fn without_cache(mut self) -> Self {
        self.cache = false;
        self
    }

    /// Whether [`DatasetFile::download_to`](crate::DatasetFile::download_to) and
    /// [`Dataset::fetch_all`] also leave a copy in the cache. Default: yes. Turn it off for large
    /// downloads that are only needed once.
    pub fn cache_downloads(mut self, keep: bool) -> Self {
        self.cache_downloads = keep;
        self
    }

    pub fn retry(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }

    /// Requests for file data in flight at once, over all reads of this client. Default 8.
    pub fn concurrency(mut self, requests: usize) -> Self {
        self.concurrency = requests.max(1);
        self
    }

    /// The largest file fetched whole to read a part of it, when the part cannot be verified on
    /// its own. Default 256 MiB.
    pub fn whole_file_limit(mut self, bytes: u64) -> Self {
        self.whole_file_limit = bytes;
        self
    }

    /// Follow locations and PDS addresses on this computer (`http://localhost`), for local
    /// development. Default: only with `IGLOO_ALLOW_LOOPBACK=1`, because a stranger's record could
    /// otherwise make this client call services that only this computer can reach.
    pub fn allow_loopback(mut self, allow: bool) -> Self {
        self.allow_loopback = allow;
        self
    }

    pub fn build(self) -> Result<Client> {
        let http = Http::new(self.retry, self.concurrency, self.allow_loopback)?;
        let atproto = match self.atproto {
            Some(atproto) => atproto,
            None => Arc::new(HttpAtProto::with_http(&self.identity, http.clone())?),
        };
        let cache = self
            .cache
            .then(|| Cache::new(self.cache_dir.unwrap_or_else(Cache::default_dir)));
        Ok(Client {
            atproto,
            session: self.session,
            ctx: ReadContext {
                http,
                cache,
                cache_downloads: self.cache_downloads,
                concurrency: self.concurrency,
                whole_file_limit: self.whole_file_limit,
            },
        })
    }
}

/// Resolves names and reads datasets. Cheap to clone; clones share connections and limits.
///
/// ```no_run
/// # async fn example() -> igloo_core::Result<()> {
/// let client = igloo_core::Client::builder().build()?;
/// let dataset = client.resolve("cldixon.com/usbr").await?;
/// println!("{}", dataset.pinned());
/// for file in dataset.files() {
///     println!("{} ({} bytes)", file.path, file.size);
/// }
/// let start = dataset.open("flows.csv")?.read_range(0..10).await?;
/// # Ok(()) }
/// ```
#[derive(Clone)]
pub struct Client {
    atproto: Arc<dyn AtProto>,
    session: Option<Arc<dyn Session>>,
    ctx: ReadContext,
}

/// What resolving found out about the owner.
struct Owner {
    did: Did,
    handle: Option<Handle>,
    document: DidDocument,
}

impl Owner {
    fn pds(&self) -> Result<Url> {
        self.document
            .pds()
            .ok_or_else(|| Error::NoPds(self.did.clone()))
    }
}

/// A verified manifest.
struct FoundManifest {
    reference: ManifestRef,
    manifest: Manifest,
    bytes: Bytes,
}

/// A dataset whose record is known, on the way to its manifest.
struct Found<'a> {
    did: &'a Did,
    record: &'a DatasetRecord,
    sources: &'a [Source],
    problems: &'a Problems,
}

impl Client {
    pub fn builder() -> ClientBuilder {
        ClientBuilder::default()
    }

    /// This client, acting for another account, or for none. Connections, cache and limits are
    /// shared.
    pub fn with_session(&self, session: Option<Arc<dyn Session>>) -> Self {
        Self {
            session,
            ..self.clone()
        }
    }

    /// The AT Protocol implementation in use.
    pub fn atproto(&self) -> &dyn AtProto {
        &*self.atproto
    }

    /// The cache, unless it is off.
    pub fn cache(&self) -> Option<&Cache> {
        self.ctx.cache.as_ref()
    }

    /// Requests made and bytes received so far, for progress displays.
    pub fn transfer(&self) -> Transfer {
        self.ctx.http.transfer()
    }

    async fn owner(&self, authority: &Authority) -> Result<Owner> {
        Ok(match authority {
            Authority::Handle(handle) => {
                let (did, document) = resolve_handle(&*self.atproto, handle).await?;
                Owner {
                    did,
                    handle: Some(handle.clone()),
                    document,
                }
            }
            Authority::Did(did) => {
                let document = self.atproto.did_document(did).await?;
                Owner {
                    did: did.clone(),
                    handle: None,
                    document,
                }
            }
        })
    }

    /// The DID behind a handle (checked in both directions) or DID.
    pub async fn identify(&self, authority: &Authority) -> Result<Did> {
        match authority {
            Authority::Did(did) => Ok(did.clone()),
            Authority::Handle(_) => self.owner(authority).await.map(|owner| owner.did),
        }
    }

    /// Where an owner's instances are, from their public records. Records that make no sense are
    /// left out.
    pub async fn instances(&self, authority: &Authority) -> Result<Vec<InstanceRecord>> {
        let owner = self.owner(authority).await?;
        self.instance_records(&owner.did, &owner.pds()?).await
    }

    async fn instance_records(&self, did: &Did, pds: &Url) -> Result<Vec<InstanceRecord>> {
        let entries = self
            .atproto
            .list_records(pds, did, INSTANCE_COLLECTION)
            .await?;
        let parse = |entry: crate::identity::RecordEntry| {
            let rkey = entry.rkey().to_owned();
            InstanceRecord::parse(entry.value, Some(&rkey))
                .inspect_err(|error| tracing::debug!(%error, "skipping an instance record"))
                .ok()
        };
        Ok(entries.into_iter().filter_map(parse).collect())
    }

    /// The records of a dataset's versions, newest first, at most `limit`. One request each.
    pub async fn versions(&self, dataset: &Dataset, limit: usize) -> Result<Vec<VersionRecord>> {
        let newest = match &dataset.record().latest {
            Some(latest) => latest.version.max(dataset.version().version),
            None => dataset.version().version,
        };
        let numbers = (1..=newest).rev().take(limit);
        let records: Vec<_> = if dataset.is_private() {
            let gate = dataset.0.sources.iter().find(|source| source.is_gate());
            let Some(gate) = gate else {
                return Ok(vec![dataset.version().clone()]);
            };
            let asks: Vec<_> = numbers.map(|number| gate.version(number)).collect();
            stream::iter(asks).buffered(4).try_collect().await?
        } else {
            let pds = self
                .atproto
                .did_document(dataset.owner())
                .await?
                .pds()
                .ok_or_else(|| Error::NoPds(dataset.owner().clone()))?;
            let asks: Vec<_> = numbers
                .map(|number| self.read_version(&pds, dataset.owner(), dataset.slug(), number))
                .collect();
            stream::iter(asks).buffered(8).try_collect().await?
        };
        Ok(records.into_iter().flatten().collect())
    }

    /// Find a dataset by name, such as `cldixon.com/usbr` or `cldixon.com/usbr@3`, and fetch its
    /// manifest.
    pub async fn resolve(&self, name: &str) -> Result<Dataset> {
        self.resolve_name(&name.parse()?).await
    }

    /// [`resolve`](Self::resolve) for a name that is already parsed.
    pub async fn resolve_name(&self, name: &Name) -> Result<Dataset> {
        let owner = self.owner(&name.authority).await?;
        let pds = owner.pds()?;
        let slug = name.dataset.as_str();
        let entry = self
            .atproto
            .get_record(&pds, &owner.did, DATASET_COLLECTION, slug)
            .await?;
        match entry {
            Some(entry) => {
                let record = DatasetRecord::parse(entry.value, Some(slug))?;
                self.resolve_public(name, owner, &pds, record).await
            }
            None => self.resolve_private(name, owner, &pds).await,
        }
    }

    async fn resolve_public(
        &self,
        name: &Name,
        owner: Owner,
        pds: &Url,
        record: DatasetRecord,
    ) -> Result<Dataset> {
        let problems = Problems::default();
        let sources = self.sources(&record.locations, &owner.did, &record, None, &problems);
        let found = Found {
            did: &owner.did,
            record: &record,
            sources: &sources,
            problems: &problems,
        };

        let (found_manifest, version) = match name.reference {
            Ref::Version(number) => {
                let version = self
                    .version_record(pds, &found, number)
                    .await?
                    .ok_or_else(|| Error::VersionNotFound {
                        name: format!("{}/{}", name.authority, name.dataset),
                        version: number,
                    })?;
                let manifest = self
                    .manifest(
                        &found,
                        version.manifest.sha256,
                        Some(version.manifest.size),
                        false,
                    )
                    .await?;
                (manifest, Ok(Some(version)))
            }
            Ref::Latest => {
                let latest = record
                    .latest
                    .as_ref()
                    .ok_or_else(|| Error::NoVersions(name.to_string()))?;
                // The version record only adds details here, so do not wait for it first.
                let (manifest, version) = join(
                    self.manifest(
                        &found,
                        latest.manifest.sha256,
                        Some(latest.manifest.size),
                        false,
                    ),
                    self.version_record(pds, &found, latest.version),
                )
                .await;
                let found = manifest?;
                if found.manifest.version != latest.version {
                    return Err(Error::InvalidManifest(format!(
                        "it is version {}, but the dataset record says {}",
                        found.manifest.version, latest.version
                    )));
                }
                (found, version)
            }
            Ref::Manifest(sha256) => {
                let manifest = self.manifest(&found, sha256, None, false).await?;
                let number = manifest.manifest.version;
                let version = self.version_record(pds, &found, number).await;
                (manifest, version)
            }
        };
        let (reference, manifest) = (found_manifest.reference, &found_manifest.manifest);

        // The manifest is what the hash vouches for. A version record that is missing or about
        // another manifest cannot change what is read, so describe the version from the manifest.
        let version = match version {
            Ok(Some(version)) if version.manifest == reference => version,
            Ok(Some(_)) if matches!(name.reference, Ref::Version(_)) => {
                return Err(Error::InvalidManifest(
                    "it is not the size its record says".into(),
                ));
            }
            other => {
                if let Err(error) = other {
                    tracing::warn!(%error, "could not read the version record");
                }
                VersionRecord::for_manifest(manifest, reference, None)
            }
        };
        if let Ref::Version(number) = name.reference
            && manifest.version != number
        {
            return Err(Error::InvalidManifest(format!(
                "it is version {}, but its record says {number}",
                manifest.version
            )));
        }
        Ok(self.dataset(
            owner,
            false,
            record,
            version,
            found_manifest,
            sources,
            problems,
        ))
    }

    /// Ask the owner's instances. A missing dataset and a refusal look the same, on purpose.
    async fn resolve_private(&self, name: &Name, owner: Owner, pds: &Url) -> Result<Dataset> {
        let not_found = || Error::NotFound(format!("{}/{}", name.authority, name.dataset));
        let session = self.session.as_ref().ok_or_else(not_found)?;
        let request = LinksRequest {
            owner: owner.did.clone(),
            dataset: name.dataset.clone(),
            manifest: match name.reference {
                Ref::Manifest(sha256) => Some(sha256),
                _ => None,
            },
            version: match name.reference {
                Ref::Version(number) => Some(number),
                _ => None,
            },
            files: FileSelection::Paths(Vec::new()),
            outboards: false,
            delegation_token: None,
        };

        let mut failure = None;
        for instance in self.instance_records(&owner.did, pds).await? {
            let gate = match GateClient::with_http(&instance.url, self.ctx.http.clone()) {
                Ok(gate) => gate,
                Err(error) => {
                    failure = Some(error);
                    continue;
                }
            };
            match gate.links(&request, Some(&**session)).await {
                Ok(answer) => {
                    return self.open_private(name, owner, &instance.url, answer).await;
                }
                Err(Error::NotFound(_)) => {}
                // Another instance may still have it. If none does, this is what to report.
                Err(error) => failure = Some(error),
            }
        }
        if failure.is_none() && name.reference == Ref::Latest {
            // Also when access was taken away: do not go on listing it.
            self.forget_private(&owner.did, &name.dataset).await;
        }
        Err(failure.unwrap_or_else(not_found))
    }

    async fn open_private(
        &self,
        name: &Name,
        owner: Owner,
        gate_url: &str,
        answer: crate::location::LinksResponse,
    ) -> Result<Dataset> {
        let (record, version) = (answer.dataset, answer.version);
        let invalid = |reason: &str| Error::InvalidResponse {
            url: gate_url.into(),
            reason: reason.into(),
        };
        record.validate()?;
        version.validate()?;
        let reference = version.manifest;
        if record.name != name.dataset || version.dataset != name.dataset {
            return Err(invalid("the gate answered for another dataset"));
        }
        let asked = match name.reference {
            Ref::Manifest(sha256) => sha256 == reference.sha256,
            Ref::Latest => true,
            Ref::Version(number) => number == version.version,
        };
        if !asked || answer.manifest.sha256 != reference.sha256 {
            return Err(invalid("the gate answered for another version"));
        }

        // Start with the gate that just answered, even if the record forgot to list it.
        let answered = Location::Gate {
            url: gate_url.into(),
        };
        let same = |location: &&Location| match location {
            Location::Gate { url } => url.trim_end_matches('/') == gate_url.trim_end_matches('/'),
            Location::Https { .. } => false,
        };
        let others = record
            .locations
            .iter()
            .filter(|location| !same(location))
            .cloned();
        let locations: Vec<_> = std::iter::once(answered).chain(others).collect();
        let problems = Problems::default();
        let session = self.session.clone();
        let sources = self.sources(&locations, &owner.did, &record, session, &problems);
        let found = Found {
            did: &owner.did,
            record: &record,
            sources: &sources,
            problems: &problems,
        };
        let found_manifest = self
            .manifest(&found, reference.sha256, Some(reference.size), true)
            .await?;
        if found_manifest.manifest.version != version.version {
            return Err(invalid("the manifest is of another version"));
        }
        self.remember_private(&owner, &record, &version, &locations)
            .await;
        Ok(self.dataset(
            owner,
            true,
            record,
            version,
            found_manifest,
            sources,
            problems,
        ))
    }

    /// A verified manifest from the cache, public or private.
    #[cfg(feature = "publish")]
    pub(crate) async fn cached_manifest(&self, reference: ManifestRef) -> Option<Manifest> {
        let cache = self.ctx.cache.clone()?;
        let key = CacheKey::Manifest(reference.sha256);
        let found = blocking(move || {
            Ok([Visibility::Public, Visibility::Private]
                .into_iter()
                .filter_map(|visibility| cache.read(visibility, &key))
                .find_map(|bytes| {
                    Manifest::parse_verified(&bytes, reference.sha256, Some(reference.size)).ok()
                }))
        });
        found.await.ok().flatten()
    }

    /// Keep the manifest of a version that was just published.
    #[cfg(feature = "publish")]
    pub(crate) async fn remember_manifest(
        &self,
        private: bool,
        reference: ManifestRef,
        bytes: Bytes,
    ) {
        let visibility = if private {
            Visibility::Private
        } else {
            Visibility::Public
        };
        let key = CacheKey::Manifest(reference.sha256);
        store(&self.ctx.cache, visibility, key, bytes).await;
    }

    fn sources(
        &self,
        locations: &[Location],
        did: &Did,
        record: &DatasetRecord,
        session: Option<Arc<dyn Session>>,
        problems: &Problems,
    ) -> Vec<Source> {
        locations
            .iter()
            .filter_map(|location| {
                Source::new(location, &self.ctx.http, did, &record.name, session.clone())
                    .inspect_err(|error| problems.skipped(location.url(), error))
                    .ok()
            })
            .collect()
    }

    /// Add to the list of private datasets that searches on this computer look through.
    async fn remember_private(
        &self,
        owner: &Owner,
        record: &DatasetRecord,
        version: &VersionRecord,
        locations: &[Location],
    ) {
        let Some(index) = self.private_index() else {
            return;
        };
        let version = record
            .latest
            .as_ref()
            .is_none_or(|latest| latest.version == version.version)
            .then_some(version);
        let handle = owner.handle.clone();
        let mut summary = DatasetSummary::new(&owner.did, handle, record, version);
        summary.locations = locations.to_vec();
        if let Err(error) = blocking(move || index.remember(vec![summary])).await {
            tracing::debug!(%error, "could not add to the private index");
        }
    }

    async fn forget_private(&self, did: &Did, slug: &Slug) {
        let (did, slug) = (did.clone(), slug.clone());
        if let Some(index) = self.private_index() {
            let _ = blocking(move || index.forget(&did, &slug)).await;
        }
    }

    /// The private datasets this computer has seen. `None` without a cache.
    pub fn private_index(&self) -> Option<PrivateIndex> {
        self.cache().map(PrivateIndex::of)
    }

    async fn version_record(
        &self,
        pds: &Url,
        found: &Found<'_>,
        version: u64,
    ) -> Result<Option<VersionRecord>> {
        self.read_version(pds, found.did, &found.record.name, version)
            .await
    }

    async fn read_version(
        &self,
        pds: &Url,
        did: &Did,
        slug: &Slug,
        version: u64,
    ) -> Result<Option<VersionRecord>> {
        let rkey = version_rkey(slug, version);
        let entry = self
            .atproto
            .get_record(pds, did, VERSION_COLLECTION, &rkey)
            .await?;
        entry
            .map(|entry| VersionRecord::parse(entry.value, Some(&rkey)))
            .transpose()
    }

    /// Get a manifest from the cache or the first location that has it, and check that it belongs
    /// to this dataset.
    async fn manifest(
        &self,
        found: &Found<'_>,
        sha256: Sha256,
        size: Option<u64>,
        private: bool,
    ) -> Result<FoundManifest> {
        let visibility = if private {
            Visibility::Private
        } else {
            Visibility::Public
        };
        let key = CacheKey::Manifest(sha256);
        let cached = match self.ctx.cache.clone() {
            Some(cache) => blocking(move || Ok(cache.read(visibility, &key))).await?,
            None => None,
        };
        let cached = cached.and_then(|bytes| {
            let manifest = Manifest::parse_verified(&bytes, sha256, size).ok()?;
            Some((Bytes::from(bytes), manifest))
        });
        let (bytes, manifest) = match cached {
            Some(cached) => cached,
            None => {
                let (bytes, manifest) = self.fetch_manifest(found, sha256, size).await?;
                store(&self.ctx.cache, visibility, key, bytes.clone()).await;
                (bytes, manifest)
            }
        };
        if manifest.owner != *found.did || manifest.dataset != found.record.name {
            return Err(Error::InvalidManifest(format!(
                "it belongs to {}/{}",
                manifest.owner, manifest.dataset
            )));
        }
        Ok(FoundManifest {
            reference: ManifestRef {
                sha256,
                size: bytes.len() as u64,
            },
            manifest,
            bytes,
        })
    }

    async fn fetch_manifest(
        &self,
        found: &Found<'_>,
        sha256: Sha256,
        size: Option<u64>,
    ) -> Result<(Bytes, Manifest)> {
        let limit = size.unwrap_or(MAX_MANIFEST_BYTES).min(MAX_MANIFEST_BYTES);
        let mut attempts = Attempts::new(found.sources, found.problems, "manifest");
        while let Some(source) = attempts.next() {
            let checked = match source.manifest(&self.ctx.http, &sha256, limit).await {
                Ok(bytes) => Manifest::parse_verified(&bytes, sha256, size).map(|m| (bytes, m)),
                Err(error) => Err(error),
            };
            match checked {
                Ok(good) => return Ok(good),
                Err(error) => attempts.failed(source, error)?,
            }
        }
        Err(attempts.exhausted())
    }

    #[allow(clippy::too_many_arguments)]
    fn dataset(
        &self,
        owner: Owner,
        private: bool,
        record: DatasetRecord,
        version: VersionRecord,
        manifest: FoundManifest,
        sources: Vec<Source>,
        problems: Problems,
    ) -> Dataset {
        Dataset(Arc::new(Inner {
            ctx: self.ctx.clone(),
            did: owner.did,
            handle: owner.handle,
            private,
            record,
            version,
            manifest: manifest.manifest,
            manifest_bytes: manifest.bytes,
            manifest_ref: manifest.reference,
            sources,
            problems,
        }))
    }
}
