//! Publishing: the instance API for tools (spec section 5), and everything around it.
//!
//! - The request and response shapes, and [`InstanceClient`], which speaks them with a publishing
//!   token.
//! - With the cargo feature `publish`: [`plan`] finds, hashes and measures local files, and
//!   [`InstanceClient::publish_plan`] uploads what is new and publishes a version.
//! - With `s3`: [`crate::bucket`] does the same for files that are already in the bucket.

#[cfg(feature = "publish")]
pub mod measure;
#[cfg(feature = "publish")]
pub mod planning;

mod instance;
#[cfg(feature = "publish")]
mod run;
#[cfg(feature = "publish")]
mod upload;

pub use instance::{InstanceClient, TOKEN_PREFIX};
#[cfg(feature = "publish")]
pub use planning::{
    IGNORE_FILE, LOCAL_MANIFEST, Plan, PlanOptions, PlanSummary, PlannedFile, Skipped, plan,
};
#[cfg(feature = "publish")]
pub use run::{Details, Published, Target};

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::hash::{Blake3, Sha256};
use crate::name::{Did, Handle, Name, Slug};
use crate::record::{
    DatasetRecord, Location, ManifestRef, Timestamp, VersionRecord, check_meta, known_locations,
    present,
};

/// What a publishing token may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Publish,
    Share,
    Read,
}

/// `GET /whoami`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhoAmI {
    pub owner: Did,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub handle: Option<Handle>,
    pub token: TokenInfo,
    pub read_only: bool,
    #[serde(deserialize_with = "known_locations")]
    pub locations: Vec<Location>,
    /// Where in which bucket the instance keeps things. Older instances do not say.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub root: Option<BucketRoot>,
}

/// The location root of an instance, by name only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BucketRoot {
    pub bucket: String,
    /// The folder in it. Empty for the bucket itself.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prefix: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenInfo {
    pub name: String,
    /// Dataset names, or `["*"]`.
    pub datasets: Vec<String>,
    pub actions: Vec<Action>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<Timestamp>,
}

/// `POST /uploads`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadsRequest {
    pub dataset: Slug,
    pub objects: Vec<UploadObject>,
}

/// An object to upload. Its hash decides its key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum UploadObject {
    Blob {
        sha256: Sha256,
        size: u64,
    },
    /// `sha256` is of the outboard itself, so that the bucket can check its bytes too.
    Outboard {
        blake3: Blake3,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<Sha256>,
        size: u64,
    },
    Manifest {
        sha256: Sha256,
        size: u64,
    },
}

/// Objects an instance answers for in one [`InstanceClient::uploads`].
pub const MAX_OBJECTS_PER_REQUEST: usize = 10_000;
/// Parts, over all objects, an instance answers for in one [`InstanceClient::uploads`].
pub const MAX_PARTS_PER_REQUEST: u64 = 50_000;
/// S3 takes no more parts than this for one object.
const MAX_PARTS: u64 = 10_000;
/// Larger objects are uploaded in parts, of this size at least.
const PART_SIZE: u64 = 64 * 1024 * 1024;

impl UploadObject {
    pub fn size(&self) -> u64 {
        match self {
            Self::Blob { size, .. } | Self::Outboard { size, .. } | Self::Manifest { size, .. } => {
                *size
            }
        }
    }

    /// How many parts it is uploaded in, at most.
    pub(crate) fn parts(&self) -> u64 {
        self.size().div_ceil(PART_SIZE).clamp(1, MAX_PARTS)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadsResponse {
    /// In the order of the request.
    pub objects: Vec<UploadTarget>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadTarget {
    pub key: String,
    /// Already in the bucket; nothing to upload.
    pub exists: bool,
    /// Signed PUT link for the whole object.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub url: Option<String>,
    /// Goes with `url`: headers the PUT must send unchanged.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// Instead of `url`, for objects over 64 MiB.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub upload: Option<MultipartUpload>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartUpload {
    pub id: String,
    pub part_size: u64,
    pub parts: Vec<PartTarget>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartTarget {
    pub n: u32,
    pub url: String,
}

/// `POST /uploads/complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompleteUpload {
    pub dataset: Slug,
    pub key: String,
    pub id: String,
    pub parts: Vec<CompletedPart>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletedPart {
    pub n: u32,
    pub etag: String,
}

/// The descriptive fields of a dataset record.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Meta {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub title: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub license: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub tags: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub readme: Option<String>,
}

impl Meta {
    /// Check the dataset record's limits, to fail before uploading anything.
    pub fn validate(&self) -> Result<()> {
        check_meta(
            self.title.as_deref(),
            self.description.as_deref(),
            self.license.as_deref(),
            self.tags.as_deref().unwrap_or_default(),
            self.readme.as_deref(),
        )
        .map_err(|reason| Error::InvalidRecord {
            collection: crate::record::DATASET_COLLECTION,
            reason,
        })
    }
}

/// `POST /publish`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishRequest {
    pub dataset: Slug,
    pub private: bool,
    pub manifest: ManifestRef,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub meta: Option<Meta>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishResponse {
    pub name: String,
    pub pinned: String,
    pub version: u64,
    pub uri: String,
}

impl PublishResponse {
    pub fn pinned_name(&self) -> Result<Name> {
        self.pinned.parse()
    }
}

/// `GET /next-version`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NextVersion {
    pub version: u64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub previous: Option<PreviousVersion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviousVersion {
    pub manifest: ManifestRef,
}

/// `GET /versions`: a dataset's history, public or private.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Versions {
    /// Newest first.
    pub versions: Vec<VersionRecord>,
    pub private: bool,
}

/// `POST /metadata`: change what a dataset's record says about it, without a new version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetadataRequest {
    pub dataset: Slug,
    pub meta: Meta,
}

/// `POST /locations`: change where a dataset's record says its files are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocationsRequest {
    pub dataset: Slug,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub add: Vec<Location>,
    /// By URL.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remove: Vec<String>,
}

/// `GET /datasets`: everything the owner has, public and private.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnedDatasets {
    pub datasets: Vec<OwnedDataset>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnedDataset {
    pub dataset: DatasetRecord,
    pub private: bool,
}

/// Answer of `POST /uploads/complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletedUpload {
    pub key: String,
}

/// Answer of `POST /members`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MembersUpdate {
    pub members: Vec<Member>,
    pub limits: MemberLimits,
}

/// How long someone just removed can still use what they already have. New links stop at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberLimits {
    /// Signed links already handed out.
    pub link_seconds: u64,
    /// The dataset's records.
    pub record_seconds: u64,
}

/// `GET /members`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Members {
    pub members: Vec<Member>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub did: Did,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub handle: Option<Handle>,
}

/// `POST /members`. Entries are handles or DIDs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MembersRequest {
    pub dataset: Slug,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub add: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remove: Vec<String>,
}

/// Body of every error answer of this API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    /// A code such as `VersionConflict` or `ReadOnly`.
    pub error: String,
    #[serde(default)]
    pub message: String,
    /// The version number to use instead, with `VersionConflict`.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shapes_match_the_spec() {
        let hash = "aa".repeat(32);
        let uploads = json!({ "dataset": "a", "objects": [
            { "kind": "blob", "sha256": hash, "size": 1 },
            { "kind": "outboard", "blake3": hash, "size": 2 },
            { "kind": "manifest", "sha256": hash, "size": 3 },
        ]});
        let parsed: UploadsRequest = serde_json::from_value(uploads.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), uploads);

        let targets = json!({ "objects": [
            { "key": "k", "exists": true },
            { "key": "k", "exists": false, "url": "https://a.com", "headers": { "a": "b" } },
            { "key": "k", "exists": false, "upload":
                { "id": "i", "partSize": 5, "parts": [{ "n": 1, "url": "https://a.com" }] } },
        ]});
        let parsed: UploadsResponse = serde_json::from_value(targets.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), targets);

        let bad = Meta {
            tags: Some(vec!["Not a tag".into()]),
            ..Default::default()
        };
        assert!(bad.validate().is_err() && Meta::default().validate().is_ok());
    }
}
