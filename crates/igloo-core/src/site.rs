//! The main site's public API (spec section 6): search over published datasets.
//!
//! The site is only an index. Loading a dataset never needs it. Titles, descriptions and names in
//! its answers were written by strangers: treat them as untrusted text.

use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::Result;
use crate::http::{Http, RetryPolicy, fetchable, join, loopback_from_env};
use crate::manifest::{Column, Format};
use crate::name::{Did, Handle, Name, Slug};
use crate::record::{
    DatasetRecord, Location, Timestamp, VersionRecord, is_loopback, known_locations, present,
};

/// The public main site, used unless `IGLOO_MAIN_SITE` says otherwise.
pub const DEFAULT_MAIN_SITE: &str = "https://igloo.cldixon.dev";

/// What to search for. Empty fields are left out.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SearchQuery {
    pub q: Option<String>,
    /// Matches column names.
    pub column: Option<String>,
    /// The DuckDB type of some column.
    pub column_type: Option<String>,
    pub format: Option<String>,
    pub tag: Option<String>,
    /// A handle or DID.
    pub owner: Option<String>,
    /// 1 to 100.
    pub limit: Option<u32>,
    /// From the previous page.
    pub cursor: Option<String>,
}

/// `GET /search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResults {
    pub datasets: Vec<DatasetSummary>,
    /// Absent on the last page.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub cursor: Option<String>,
}

/// A dataset as the site lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetSummary {
    /// `<handle>/<slug>`, or `<did>/<slug>` for an owner without a valid handle.
    pub name: String,
    pub did: Did,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub handle: Option<Handle>,
    pub slug: Slug,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub pinned: Option<String>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub latest: Option<LatestSummary>,
    #[serde(deserialize_with = "known_locations")]
    pub locations: Vec<Location>,
    pub updated_at: Timestamp,
}

impl DatasetSummary {
    /// Describe a dataset the way the site would. `version` is its newest version's record.
    pub fn new(
        did: &Did,
        handle: Option<Handle>,
        record: &DatasetRecord,
        version: Option<&VersionRecord>,
    ) -> Self {
        let slug = record.name.clone();
        let manifest = record.latest.as_ref().map(|latest| latest.manifest);
        let manifest = manifest.or(version.map(|version| version.manifest));
        Self {
            name: match &handle {
                Some(handle) => format!("{handle}/{slug}"),
                None => format!("{did}/{slug}"),
            },
            did: did.clone(),
            handle,
            pinned: manifest.map(|manifest| {
                Name::pinned(did.clone(), slug.clone(), manifest.sha256).to_string()
            }),
            slug,
            title: record.title.clone(),
            description: record.description.clone(),
            license: record.license.clone(),
            tags: record.tags.clone(),
            latest: version.map(|version| LatestSummary {
                version: version.version,
                files: version.files,
                bytes: version.bytes,
                rows: version.rows,
                formats: version.formats.clone(),
                columns: version.columns.clone(),
                created_at: version.created_at.clone(),
            }),
            locations: record.locations.clone(),
            updated_at: record
                .updated_at
                .clone()
                .unwrap_or_else(|| record.created_at.clone()),
        }
    }
}

/// The newest version of a [`DatasetSummary`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestSummary {
    pub version: u64,
    pub files: u64,
    pub bytes: u64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub rows: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub formats: Vec<Format>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<Column>,
    pub created_at: Timestamp,
}

/// `GET /datasets/<owner>/<slug>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SiteDataset {
    pub dataset: DatasetSummary,
    pub record: DatasetRecord,
    /// Newest first.
    pub versions: Vec<VersionRecord>,
}

/// `GET /owners/<owner>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SiteOwner {
    pub owner: OwnerProfile,
    pub datasets: Vec<DatasetSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerProfile {
    pub did: Did,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub handle: Option<Handle>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_name: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub avatar: Option<String>,
}

/// Talks to a main site.
#[derive(Clone)]
pub struct SiteClient {
    http: Http,
    base: Url,
}

impl SiteClient {
    pub fn new(base: &str) -> Result<Self> {
        let base = fetchable(base)?;
        let local = loopback_from_env() || is_loopback(&base);
        Ok(Self {
            http: Http::new(RetryPolicy::default(), 8, local)?,
            base,
        })
    }

    /// `IGLOO_MAIN_SITE`, or [`DEFAULT_MAIN_SITE`].
    pub fn from_env() -> Result<Self> {
        let site = std::env::var("IGLOO_MAIN_SITE").ok();
        Self::new(
            site.as_deref()
                .filter(|site| !site.is_empty())
                .unwrap_or(DEFAULT_MAIN_SITE),
        )
    }

    pub async fn search(&self, query: &SearchQuery) -> Result<SearchResults> {
        let mut url = join(&self.base, "api/v1/search");
        let limit = query.limit.map(|limit| limit.to_string());
        for (name, value) in [
            ("q", &query.q),
            ("column", &query.column),
            ("type", &query.column_type),
            ("format", &query.format),
            ("tag", &query.tag),
            ("owner", &query.owner),
            ("limit", &limit),
            ("cursor", &query.cursor),
        ] {
            if let Some(value) = value {
                url.query_pairs_mut().append_pair(name, value);
            }
        }
        self.http.get_json(&url).await
    }

    pub async fn dataset(&self, name: &Name) -> Result<SiteDataset> {
        let path = format!("api/v1/datasets/{}/{}", name.authority, name.dataset);
        self.http.get_json(&join(&self.base, &path)).await
    }

    /// `owner` is a handle or DID.
    pub async fn owner(&self, owner: &str) -> Result<SiteOwner> {
        let path = format!("api/v1/owners/{owner}");
        self.http.get_json(&join(&self.base, &path)).await
    }
}
