//! Locations (spec section 4): where a dataset's bytes may be, and how to ask for them.
//!
//! A location is only a hint. Everything read through one is checked against a hash elsewhere.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use url::Url;

use crate::error::{Error, ProblemKind, Result};
use crate::hash::Sha256;
use crate::http::{Http, RetryPolicy, fetchable, join, loopback_from_env};
use crate::identity::Session;
use crate::manifest::{FileEntry, MAX_MANIFEST_BYTES, Manifest, manifest_key, object_url};
use crate::name::{Did, Slug};
use crate::record::{
    DatasetRecord, Location, ManifestRef, Record, SpaceId, Timestamp, VersionRecord, is_loopback,
    present,
};

/// The most files one links request may name.
pub const MAX_LINKS: usize = 10_000;
/// Gates refuse bodies over 2 MiB; stop well before, leaving room for the token.
const MAX_LINKS_BYTES: usize = 1900 * 1024;

/// Which files a links request asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileSelection {
    /// Every file. A gate answers with the first [`MAX_LINKS`] and says so if there are more.
    All,
    /// These paths. An empty list asks for the records and manifest only.
    Paths(Vec<String>),
}

impl Serialize for FileSelection {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::All => serializer.serialize_str("*"),
            Self::Paths(paths) => paths.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for FileSelection {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Either {
            Star(String),
            Paths(Vec<String>),
        }
        match Either::deserialize(deserializer)? {
            Either::Star(star) if star == "*" => Ok(Self::All),
            Either::Star(_) => Err(de::Error::custom("expected \"*\" or a list of paths")),
            Either::Paths(paths) => Ok(Self::Paths(paths)),
        }
    }
}

/// Body of `POST /igloo/v1/links`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinksRequest {
    pub owner: Did,
    pub dataset: Slug,
    /// Default: the latest version.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub manifest: Option<Sha256>,
    /// A version by its number. `manifest` wins if both are set.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub version: Option<u64>,
    pub files: FileSelection,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub outboards: bool,
    /// One-time proof of who is asking. Required for private datasets.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub delegation_token: Option<String>,
}

/// Answer of `POST /igloo/v1/links`. The URLs are secrets until they expire.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinksResponse {
    pub expires_at: Timestamp,
    pub dataset: DatasetRecord,
    pub version: VersionRecord,
    pub manifest: SignedManifest,
    pub files: Vec<SignedFile>,
    /// All files were asked for and there are more: ask for the rest by path.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedManifest {
    pub sha256: Sha256,
    pub size: u64,
    pub url: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedFile {
    pub path: String,
    pub sha256: Sha256,
    pub size: u64,
    pub url: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub outboard_url: Option<String>,
}

/// Answer of `GET /igloo/v1/info`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateInfo {
    pub igloo: u64,
    pub software: String,
    pub mode: String,
    /// Absent when the instance serves many accounts.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub owner: Option<Did>,
    #[serde(default)]
    pub uploads: bool,
}

/// Answer of `GET /igloo/v1/datasets/<owner>/<dataset>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateDataset {
    pub dataset: DatasetRecord,
    /// Newest first.
    pub versions: Vec<VersionRecord>,
}

/// Talks to one instance's gate.
#[derive(Clone)]
pub struct GateClient {
    http: Http,
    origin: Url,
}

impl GateClient {
    /// For an instance the user chose. It may be on this machine, and then so may its links.
    pub fn new(origin: &str) -> Result<Self> {
        let origin = fetchable(origin)?;
        let local = loopback_from_env() || is_loopback(&origin);
        Ok(Self {
            http: Http::new(RetryPolicy::default(), 8, local)?,
            origin,
        })
    }

    /// For an instance named by a record.
    pub(crate) fn with_http(origin: &str, http: Http) -> Result<Self> {
        let origin = http.follow(origin)?;
        Ok(Self { http, origin })
    }

    /// `GET /datasets/<owner>/<dataset>`: the records of a public dataset, newest version first.
    pub async fn dataset(&self, owner: &Did, dataset: &Slug) -> Result<GateDataset> {
        let path = format!("igloo/v1/datasets/{owner}/{dataset}");
        self.http.get_json(&join(&self.origin, &path)).await
    }

    /// `GET /manifests/<owner>/<dataset>/sha256:<hash>`: a public dataset's manifest, verified.
    pub async fn manifest(
        &self,
        owner: &Did,
        dataset: &Slug,
        reference: ManifestRef,
    ) -> Result<(bytes::Bytes, Manifest)> {
        let path = format!(
            "igloo/v1/manifests/{owner}/{dataset}/sha256:{}",
            reference.sha256
        );
        let limit = reference.size.min(MAX_MANIFEST_BYTES);
        let bytes = self.http.get(&join(&self.origin, &path), limit).await?;
        let manifest = Manifest::parse_verified(&bytes, reference.sha256, Some(reference.size))?;
        Ok((bytes, manifest))
    }

    pub async fn info(&self) -> Result<GateInfo> {
        self.http
            .get_json(&join(&self.origin, "igloo/v1/info"))
            .await
    }

    /// Ask for signed links. With a session, each try sends a fresh delegation token in place of
    /// the request's own.
    ///
    /// A 404 is a gate's only refusal, whatever the reason, and becomes [`Error::NotFound`].
    pub async fn links(
        &self,
        request: &LinksRequest,
        session: Option<&dyn Session>,
    ) -> Result<LinksResponse> {
        let url = join(&self.origin, "igloo/v1/links");
        let space = SpaceId {
            owner: request.owner.clone(),
            dataset: request.dataset.clone(),
        };
        self.http
            .retrying(async || {
                let mut request = request.clone();
                if let Some(session) = session {
                    request.delegation_token = Some(session.delegation_token(&space).await?);
                }
                self.http.post_json(&url, &request).await
            })
            .await
            .map_err(|e| match e {
                Error::Http { status: 404, .. } => {
                    Error::NotFound(format!("{}/{}", request.owner, request.dataset))
                }
                other => other,
            })
    }
}

/// Which object of a file.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Part {
    Data,
    Outboard,
}

struct Link {
    data: String,
    outboard: Option<String>,
    fresh_until: Instant,
}

/// A gate as the source of one version of one dataset.
struct GateSource {
    client: GateClient,
    owner: Did,
    dataset: Slug,
    /// Only for private datasets.
    session: Option<Arc<dyn Session>>,
    /// Held during a request, so that parallel readers share one instead of each sending their own.
    links: tokio::sync::Mutex<HashMap<String, Link>>,
}

enum Kind {
    Https,
    Gate(Box<GateSource>),
}

/// One location of a resolved dataset, and how well it has been doing.
pub(crate) struct Source {
    pub location: Location,
    kind: Kind,
    /// 0 healthy, 1 unavailable, 2 corrupt. Troubled sources are tried last.
    trouble: AtomicU8,
}

impl Source {
    pub fn new(
        location: &Location,
        http: &Http,
        owner: &Did,
        dataset: &Slug,
        session: Option<Arc<dyn Session>>,
    ) -> Result<Self> {
        let kind = match location {
            Location::Https { url } => {
                http.follow(url)?;
                Kind::Https
            }
            Location::Gate { url } => Kind::Gate(Box::new(GateSource {
                client: GateClient::with_http(url, http.clone())?,
                owner: owner.clone(),
                dataset: dataset.clone(),
                session,
                links: Default::default(),
            })),
        };
        Ok(Self {
            location: location.clone(),
            kind,
            trouble: AtomicU8::new(0),
        })
    }

    pub fn trouble(&self) -> u8 {
        self.trouble.load(Ordering::Relaxed)
    }

    pub fn is_corrupt(&self) -> bool {
        self.trouble() == 2
    }

    /// A single missing object says nothing about the rest of a location.
    pub fn note(&self, problem: ProblemKind) {
        let level = match problem {
            ProblemKind::Missing => 0,
            ProblemKind::Unavailable => 1,
            ProblemKind::Corrupt => 2,
        };
        self.trouble.fetch_max(level, Ordering::Relaxed);
    }

    /// Fetch the bytes of a manifest. Unverified.
    pub async fn manifest(&self, http: &Http, sha256: &Sha256, limit: u64) -> Result<bytes::Bytes> {
        let url = match &self.kind {
            Kind::Https => object_url(self.location.url(), &manifest_key(sha256))?,
            Kind::Gate(gate) => {
                let request = gate.request(*sha256, FileSelection::Paths(Vec::new()));
                http.follow(&gate.links(&request).await?.manifest.url)?
            }
        };
        http.get(&url, limit).await
    }

    pub fn is_gate(&self) -> bool {
        matches!(self.kind, Kind::Gate(_))
    }

    /// Ask a gate for the record of another version. `None` if it does not have it.
    pub async fn version(&self, number: u64) -> Result<Option<VersionRecord>> {
        let Kind::Gate(gate) = &self.kind else {
            return Ok(None);
        };
        let request = LinksRequest {
            owner: gate.owner.clone(),
            dataset: gate.dataset.clone(),
            manifest: None,
            version: Some(number),
            files: FileSelection::Paths(Vec::new()),
            outboards: false,
            delegation_token: None,
        };
        match gate.links(&request).await {
            Ok(answer) if answer.version.version == number => {
                answer.version.validate()?;
                Ok(Some(answer.version))
            }
            Ok(_) => Err(Error::InvalidResponse {
                url: gate.client.origin.to_string(),
                reason: "the gate answered for another version".into(),
            }),
            Err(Error::NotFound(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// A URL for one object of `file`.
    pub async fn url(&self, manifest: &Sha256, file: &FileEntry, part: Part) -> Result<Url> {
        match (&self.kind, part, &file.outboard) {
            (Kind::Gate(gate), ..) => gate.link(manifest, file, part).await,
            (Kind::Https, Part::Outboard, Some(outboard)) => {
                object_url(self.location.url(), &outboard.key)
            }
            (Kind::Https, ..) => object_url(self.location.url(), &file.key),
        }
    }

    /// Whether `error` may just mean that a signed link is no longer good: it expired early, or was
    /// revoked. If so, forget the link, so that [`url`](Self::url) asks for a new one.
    pub async fn renew(&self, file: &FileEntry, error: &Error) -> bool {
        match (&self.kind, error) {
            (
                Kind::Gate(gate),
                Error::Http {
                    status: 400 | 401 | 403,
                    ..
                },
            ) => {
                gate.links.lock().await.remove(&file.path);
                true
            }
            _ => false,
        }
    }

    /// Get links for many files at once, so that reading them one by one needs no more requests.
    pub async fn prepare(&self, manifest: &Sha256, files: &[FileEntry]) -> Result<()> {
        let Kind::Gate(gate) = &self.kind else {
            return Ok(());
        };
        let mut links = gate.links.lock().await;
        gate.refresh(&mut links, manifest, FileSelection::All)
            .await?;
        // More files than one answer holds: ask for the rest by path.
        let rest = files.iter().filter(|file| !links.contains_key(&file.path));
        for paths in batches(rest) {
            gate.refresh(&mut links, manifest, FileSelection::Paths(paths))
                .await?;
        }
        Ok(())
    }
}

/// Split into requests a gate accepts.
fn batches<'a>(files: impl IntoIterator<Item = &'a FileEntry>) -> Vec<Vec<String>> {
    let mut batches: Vec<Vec<String>> = Vec::new();
    let mut bytes = 0;
    for file in files {
        // As JSON: quotes, a comma, and at worst six bytes for each one (`\u0000`).
        let cost = serde_json::to_string(&file.path).map_or(file.path.len() * 6, |s| s.len()) + 1;
        if batches.last().is_none_or(|b| b.len() == MAX_LINKS) || bytes + cost > MAX_LINKS_BYTES {
            batches.push(Vec::new());
            bytes = 0;
        }
        bytes += cost;
        if let Some(batch) = batches.last_mut() {
            batch.push(file.path.clone());
        }
    }
    batches
}

impl GateSource {
    fn request(&self, manifest: Sha256, files: FileSelection) -> LinksRequest {
        LinksRequest {
            owner: self.owner.clone(),
            dataset: self.dataset.clone(),
            manifest: Some(manifest),
            version: None,
            files,
            outboards: true,
            delegation_token: None,
        }
    }

    async fn links(&self, request: &LinksRequest) -> Result<LinksResponse> {
        let response = self.client.links(request, self.session.as_deref()).await?;
        if request
            .manifest
            .is_some_and(|asked| asked != response.manifest.sha256)
        {
            return Err(Error::InvalidResponse {
                url: self.client.origin.to_string(),
                reason: "the gate answered for another version".into(),
            });
        }
        Ok(response)
    }

    async fn refresh(
        &self,
        links: &mut HashMap<String, Link>,
        manifest: &Sha256,
        files: FileSelection,
    ) -> Result<()> {
        let response = self.links(&self.request(*manifest, files)).await?;
        // Stop using links a little early. If this machine's clock is wrong they may all look
        // expired, so give new ones a few seconds; the store has the last word anyway.
        let left = response
            .expires_at
            .to_datetime()
            .signed_duration_since(Utc::now());
        let left = left
            .to_std()
            .unwrap_or_default()
            .saturating_sub(Duration::from_secs(10));
        let fresh_until =
            Instant::now() + left.clamp(Duration::from_secs(5), Duration::from_secs(3600));
        links.extend(response.files.into_iter().map(|file| {
            (
                file.path,
                Link {
                    data: file.url,
                    outboard: file.outboard_url,
                    fresh_until,
                },
            )
        }));
        Ok(())
    }

    async fn link(&self, manifest: &Sha256, file: &FileEntry, part: Part) -> Result<Url> {
        let mut links = self.links.lock().await;
        if links
            .get(&file.path)
            .is_none_or(|link| link.fresh_until <= Instant::now())
        {
            links.remove(&file.path);
            let files = FileSelection::Paths(vec![file.path.clone()]);
            self.refresh(&mut links, manifest, files).await?;
        }
        let link = links.get(&file.path).and_then(|link| match part {
            Part::Data => Some(&link.data),
            Part::Outboard => link.outboard.as_ref(),
        });
        match link {
            Some(url) => self.client.http.follow(url),
            None => Err(Error::NotFound(file.path.clone())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_request_json() {
        let mut request = LinksRequest {
            owner: "did:web:a.com".parse().unwrap(),
            dataset: "usbr".parse().unwrap(),
            manifest: None,
            version: None,
            files: FileSelection::All,
            outboards: false,
            delegation_token: None,
        };
        let json = |r: &LinksRequest| serde_json::to_value(r).unwrap();
        assert_eq!(
            json(&request),
            serde_json::json!({ "owner": "did:web:a.com", "dataset": "usbr", "files": "*" })
        );
        request.files = FileSelection::Paths(vec!["a".into()]);
        request.delegation_token = Some("t".into());
        request.outboards = true;
        assert_eq!(json(&request)["files"], serde_json::json!(["a"]));
        assert_eq!(json(&request)["delegationToken"], "t");
        assert_eq!(json(&request)["outboards"], true);
        assert!(serde_json::from_str::<FileSelection>("\"all\"").is_err());
    }

    #[test]
    fn batches_fit_a_request() {
        let file = |path: String| FileEntry {
            path,
            key: "k".into(),
            size: 0,
            sha256: Sha256::of(b""),
            blake3: None,
            outboard: None,
            format: None,
            rows: None,
            schema: None,
        };
        let short: Vec<_> = (0..25_000).map(|n| file(n.to_string())).collect();
        let sizes: Vec<_> = batches(&short).iter().map(Vec::len).collect();
        assert_eq!(sizes, [10_000, 10_000, 5_000]);
        let long: Vec<_> = (0..3000).map(|n| file(format!("{n:01000}"))).collect();
        let split = batches(&long);
        assert_eq!(split.iter().map(Vec::len).sum::<usize>(), 3000);
        assert!(split.len() > 1 && batches(&[]).is_empty());
        for batch in split {
            assert!(serde_json::to_vec(&batch).unwrap().len() <= MAX_LINKS_BYTES + 2);
        }
    }
}
