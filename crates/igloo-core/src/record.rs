//! The AT Protocol records Igloo writes and reads (spec section 2).
//!
//! Parse untrusted JSON with [`Record::parse`]; it checks everything the spec says. Unknown fields
//! are ignored. Times are kept as written.

use std::{fmt, marker::PhantomData, str::FromStr};

use chrono::{DateTime, FixedOffset, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use url::Url;

use crate::error::{Error, Result};
use crate::hash::Sha256;
use crate::manifest::{Column, Format, Manifest};
use crate::name::{Did, MAX_SAFE_INTEGER, Slug};

macro_rules! namespace {
    () => {
        "dev.cldixon.igloo"
    };
}

/// The lexicon namespace. The only place in the Rust code that spells it out.
pub const NAMESPACE: &str = namespace!();
/// Collection of [`DatasetRecord`]s, and the type of the Space that holds a private dataset.
pub const DATASET_COLLECTION: &str = concat!(namespace!(), ".dataset");
/// Collection of [`VersionRecord`]s.
pub const VERSION_COLLECTION: &str = concat!(namespace!(), ".version");
/// Collection of [`InstanceRecord`]s.
pub const INSTANCE_COLLECTION: &str = concat!(namespace!(), ".instance");
/// The main site's "look at this record again" XRPC procedure.
pub const NOTIFY_RECORD: &str = concat!(namespace!(), ".notifyRecord");

/// The OAuth scope that lets a client ask for access to datasets others shared with its user.
pub const READER_SCOPE: &str = concat!(
    "space:",
    namespace!(),
    ".dataset?authority=*&collection=",
    namespace!(),
    ".dataset&action=read"
);

/// A record of one of Igloo's collections.
pub trait Record: Serialize + de::DeserializeOwned {
    /// The collection, which is also the record's `$type`.
    const COLLECTION: &'static str;

    /// The key the record must be stored under.
    fn rkey(&self) -> String;

    /// Check the rules that types alone do not enforce. Returns the reason on failure.
    fn check(&self) -> Result<(), String>;

    /// Check everything the spec says about this record.
    fn validate(&self) -> Result<()> {
        self.check().map_err(|reason| Error::InvalidRecord {
            collection: Self::COLLECTION,
            reason,
        })
    }

    /// Parse and validate. `rkey` is the key the record was found under, when known.
    fn parse(value: serde_json::Value, rkey: Option<&str>) -> Result<Self> {
        let invalid = |reason| Error::InvalidRecord {
            collection: Self::COLLECTION,
            reason,
        };
        let record: Self = serde_json::from_value(value).map_err(|e| invalid(e.to_string()))?;
        record.validate()?;
        match rkey {
            Some(rkey) if rkey != record.rkey() => Err(invalid(format!(
                "it is stored as {rkey:?} but describes {:?}",
                record.rkey()
            ))),
            _ => Ok(record),
        }
    }
}

/// The `$type` field of record `R`. Holds nothing: it writes the right value and refuses others.
pub struct Type<R>(PhantomData<fn() -> R>);

impl<R> Default for Type<R> {
    fn default() -> Self {
        Self(PhantomData)
    }
}
impl<R> Clone for Type<R> {
    fn clone(&self) -> Self {
        Self::default()
    }
}
impl<R> PartialEq for Type<R> {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl<R: Record> fmt::Debug for Type<R> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(R::COLLECTION)
    }
}
impl<R: Record> Serialize for Type<R> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(R::COLLECTION)
    }
}
impl<'de, R: Record> Deserialize<'de> for Type<R> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let found = String::deserialize(deserializer)?;
        if found == R::COLLECTION {
            Ok(Self::default())
        } else {
            Err(de::Error::custom(format!(
                "$type is {found:?}, expected {:?}",
                R::COLLECTION
            )))
        }
    }
}

/// An RFC 3339 time with an offset, kept exactly as written.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Timestamp(String);

impl Timestamp {
    /// The current time, in UTC with milliseconds.
    pub fn now() -> Self {
        Utc::now().into()
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn to_datetime(&self) -> DateTime<FixedOffset> {
        // Checked when the value was made.
        DateTime::parse_from_rfc3339(&self.0).unwrap_or_default()
    }
}

impl From<DateTime<Utc>> for Timestamp {
    fn from(time: DateTime<Utc>) -> Self {
        Self(time.to_rfc3339_opts(SecondsFormat::Millis, true))
    }
}
impl fmt::Display for Timestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl FromStr for Timestamp {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        // chrono also takes a space or lowercase letters, which AT Protocol does not.
        let strict = s.as_bytes().get(10) == Some(&b'T') && !s.contains(['t', 'z', ' ']);
        if strict && DateTime::parse_from_rfc3339(s).is_ok() {
            Ok(Self(s.into()))
        } else {
            Err(Error::InvalidTime(s.into()))
        }
    }
}
impl TryFrom<String> for Timestamp {
    type Error = Error;
    fn try_from(s: String) -> Result<Self> {
        s.parse()
    }
}
impl From<Timestamp> for String {
    fn from(time: Timestamp) -> String {
        time.0
    }
}

/// Reads an optional field, refusing an explicit `null`: absent and null are different in a
/// lexicon, and the TypeScript side refuses null too.
pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

/// Reads a list of locations, leaving out those of a type this version does not know. One of a
/// known type that is wrong is still an error.
pub(crate) fn known_locations<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<Location>, D::Error> {
    #[derive(Deserialize)]
    struct Head {
        r#type: String,
    }
    let all = Vec::<serde_json::Value>::deserialize(deserializer)?;
    if all.len() > MAX_LOCATIONS {
        return Err(de::Error::custom(format!(
            "it has {} locations, at most {MAX_LOCATIONS}",
            all.len()
        )));
    }
    let mut known = Vec::with_capacity(all.len());
    for value in all {
        let head = Head::deserialize(&value).map_err(de::Error::custom)?;
        if matches!(head.r#type.as_str(), "https" | "gate") {
            let location: Location = serde_json::from_value(value).map_err(de::Error::custom)?;
            location.check().map_err(de::Error::custom)?;
            known.push(location);
        }
    }
    Ok(known)
}

/// The most locations a dataset record may have, counting those of an unknown type.
const MAX_LOCATIONS: usize = 16;

/// A place that may have a dataset's bytes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Location {
    /// A public root, read with plain GET.
    Https { url: String },
    /// An instance's origin, which hands out signed links.
    Gate { url: String },
}

impl Location {
    pub fn url(&self) -> &str {
        match self {
            Self::Https { url } | Self::Gate { url } => url,
        }
    }

    /// Check that a record may hold it.
    pub fn validate(&self) -> Result<()> {
        self.check().map_err(|reason| Error::InvalidUrl {
            url: self.url().into(),
            reason,
        })
    }

    fn check(&self) -> Result<(), String> {
        let url = check_url(self.url())?;
        match self {
            Self::Gate { .. } if url.path() != "/" => Err(format!(
                "a gate's URL is an origin without a path, not {:?}",
                self.url()
            )),
            _ => Ok(()),
        }
    }
}

/// Parse a URL that must be https (http for localhost and 127.0.0.1 only), without credentials,
/// query or fragment.
fn check_url(input: &str) -> Result<Url, String> {
    let url = Url::parse(input).map_err(|e| format!("bad URL {input:?}: {e}"))?;
    if !is_allowed_scheme(&url) {
        return Err(format!("{input:?} must be https"));
    }
    let bare = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    if bare {
        Ok(url)
    } else {
        Err(format!("{input:?} must be a plain URL without extras"))
    }
}

/// https anywhere; http only to this machine, for local development and tests.
pub(crate) fn is_allowed_scheme(url: &Url) -> bool {
    match url.scheme() {
        "https" => url.host_str().is_some_and(|h| !h.is_empty()),
        "http" => matches!(url.host_str(), Some("localhost" | "127.0.0.1")),
        _ => false,
    }
}

/// Whether a URL points at this very machine, over any scheme.
pub(crate) fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            name == "localhost" || name.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.to_ipv4_mapped().is_some_and(|ip| ip.is_loopback())
        }
        None => false,
    }
}

/// Names a manifest by its hash.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ManifestRef {
    pub sha256: Sha256,
    pub size: u64,
}

/// The newest version, as named by a [`DatasetRecord`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Latest {
    pub version: u64,
    pub manifest: ManifestRef,
    pub created_at: Timestamp,
}

/// A dataset. Stored under its name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetRecord {
    #[serde(rename = "$type")]
    pub record_type: Type<DatasetRecord>,
    pub name: Slug,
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
    /// Markdown.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub readme: Option<String>,
    /// In order of preference. Those of a type this version does not know are left out.
    #[serde(deserialize_with = "known_locations")]
    pub locations: Vec<Location>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub latest: Option<Latest>,
    pub created_at: Timestamp,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub updated_at: Option<Timestamp>,
}

impl Record for DatasetRecord {
    const COLLECTION: &'static str = DATASET_COLLECTION;

    fn rkey(&self) -> String {
        self.name.to_string()
    }

    fn check(&self) -> Result<(), String> {
        check_meta(
            self.title.as_deref(),
            self.description.as_deref(),
            self.license.as_deref(),
            &self.tags,
            self.readme.as_deref(),
        )?;
        if self.locations.is_empty() {
            return Err("it has no location of a type this software knows".into());
        }
        check_count("locations", self.locations.len(), MAX_LOCATIONS)?;
        self.locations.iter().try_for_each(Location::check)?;
        if let Some(latest) = &self.latest {
            check_version(latest.version)?;
            check_integer("latest.manifest.size", latest.manifest.size)?;
        }
        Ok(())
    }
}

/// One published version. Never edited. Stored under `<dataset>:<number>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionRecord {
    #[serde(rename = "$type")]
    pub record_type: Type<VersionRecord>,
    pub dataset: Slug,
    pub version: u64,
    pub manifest: ManifestRef,
    /// How many files.
    pub files: u64,
    /// Sum of the file sizes.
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
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<String>,
    pub created_at: Timestamp,
}

impl VersionRecord {
    /// The record that announces `manifest`, with its summary.
    pub fn for_manifest(manifest: &Manifest, reference: ManifestRef, note: Option<String>) -> Self {
        let summary = manifest.summarize();
        Self {
            record_type: Type::default(),
            dataset: manifest.dataset.clone(),
            version: manifest.version,
            manifest: reference,
            files: summary.files,
            bytes: summary.bytes,
            rows: summary.rows,
            formats: summary.formats,
            columns: summary.columns,
            note,
            created_at: manifest.created_at.clone(),
        }
    }
}

/// The key of a version's record.
pub fn version_rkey(dataset: &Slug, version: u64) -> String {
    format!("{dataset}:{version}")
}

impl Record for VersionRecord {
    const COLLECTION: &'static str = VERSION_COLLECTION;

    fn rkey(&self) -> String {
        version_rkey(&self.dataset, self.version)
    }

    fn check(&self) -> Result<(), String> {
        check_version(self.version)?;
        check_integer("manifest.size", self.manifest.size)?;
        check_integer("files", self.files)?;
        check_integer("bytes", self.bytes)?;
        check_integer("rows", self.rows.unwrap_or(0))?;
        check_count("formats", self.formats.len(), 16)?;
        check_count("columns", self.columns.len(), 200)?;
        check_chars("note", self.note.as_deref(), 1000)
    }
}

/// Where an owner's instance is. Always public. Stored under the instance's host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceRecord {
    #[serde(rename = "$type")]
    pub record_type: Type<InstanceRecord>,
    /// An origin.
    pub url: String,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    pub created_at: Timestamp,
}

impl Record for InstanceRecord {
    const COLLECTION: &'static str = INSTANCE_COLLECTION;

    fn rkey(&self) -> String {
        Url::parse(&self.url)
            .ok()
            .and_then(|url| {
                let host = url.host_str()?.to_string();
                Some(
                    url.port()
                        .map_or(host.clone(), |port| format!("{host}:{port}")),
                )
            })
            .unwrap_or_default()
    }

    fn check(&self) -> Result<(), String> {
        if check_url(&self.url)?.path() != "/" {
            return Err(format!(
                "url is an origin without a path, not {:?}",
                self.url
            ));
        }
        Ok(())
    }
}

/// Check the parts of a dataset record its owner writes by hand. Shared with publishing.
pub(crate) fn check_meta(
    title: Option<&str>,
    description: Option<&str>,
    license: Option<&str>,
    tags: &[String],
    readme: Option<&str>,
) -> Result<(), String> {
    check_chars("title", title, 200)?;
    check_chars("description", description, 3000)?;
    check_chars("license", license, 100)?;
    if readme.is_some_and(|r| r.len() > 50_000) {
        return Err("readme is over 50,000 bytes".into());
    }
    check_count("tags", tags.len(), 20)?;
    match tags.iter().find(|tag| !is_tag(tag)) {
        Some(tag) => Err(format!("bad tag {tag:?}")),
        None => Ok(()),
    }
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$`, at most 40.
fn is_tag(tag: &str) -> bool {
    tag.len() <= 40
        && tag.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn check_chars(field: &str, value: Option<&str>, max: usize) -> Result<(), String> {
    match value {
        Some(value) if value.chars().count() > max => {
            Err(format!("{field} is over {max} characters"))
        }
        _ => Ok(()),
    }
}

fn check_count(field: &str, count: usize, max: usize) -> Result<(), String> {
    if count > max {
        Err(format!("{field} has {count} entries, at most {max}"))
    } else {
        Ok(())
    }
}

pub(crate) fn check_integer(field: &str, value: u64) -> Result<(), String> {
    if value > MAX_SAFE_INTEGER {
        Err(format!("{field} is over 2^53 - 1"))
    } else {
        Ok(())
    }
}

pub(crate) fn check_version(version: u64) -> Result<(), String> {
    if version == 0 {
        return Err("version numbers start at 1".into());
    }
    check_integer("version", version)
}

/// The AT Protocol Space that holds a private dataset's records.
///
/// `Display` writes the form a PDS takes: `at:space/<owner>/<type>/<key>`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SpaceId {
    pub owner: Did,
    pub dataset: Slug,
}

impl fmt::Display for SpaceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "at:space/{}/{DATASET_COLLECTION}/{}",
            self.owner, self.dataset
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn cases<R: Record>(fixtures: &Value) {
        let rkey = fixtures["rkey"].as_str().unwrap();
        for value in fixtures["valid"].as_array().unwrap() {
            let record = R::parse(value.clone(), Some(rkey)).unwrap();
            // What we write is what was read, minus fields we do not know.
            let mut known = value.clone();
            known.as_object_mut().unwrap().remove("futureField");
            if let Some(locations) = known["locations"].as_array_mut() {
                locations.retain(|l| l["type"] == "https" || l["type"] == "gate");
            }
            if known["locations"].is_null() {
                known.as_object_mut().unwrap().remove("locations");
            }
            assert_eq!(serde_json::to_value(&record).unwrap(), known);
            assert!(R::parse(value.clone(), Some("other")).is_err());
        }
        for case in fixtures["invalid"].as_array().unwrap() {
            let result = R::parse(case["record"].clone(), Some(rkey));
            assert!(
                matches!(result, Err(Error::InvalidRecord { .. })),
                "{}",
                case["why"]
            );
            // And for the stated reason, not just because of a rkey that no longer matches.
            assert!(
                R::parse(case["record"].clone(), None).is_err(),
                "{}",
                case["why"]
            );
        }
    }

    #[test]
    fn shared_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../../spec/fixtures/records.json")).unwrap();
        cases::<DatasetRecord>(&fixtures["dataset"]);
        cases::<VersionRecord>(&fixtures["version"]);
        if !fixtures["instance"].is_null() {
            cases::<InstanceRecord>(&fixtures["instance"]);
        }
    }

    #[test]
    fn instance_records() {
        let instance = |url: &str| {
            json!({ "$type": INSTANCE_COLLECTION, "url": url, "name": "Maya's data",
                    "createdAt": "2026-12-23T18:12:00Z" })
        };
        let parse = |url: &str, rkey| InstanceRecord::parse(instance(url), rkey);
        assert!(parse("https://data.example.com", Some("data.example.com")).is_ok());
        assert!(parse("http://localhost:3000", Some("localhost:3000")).is_ok());
        assert!(parse("https://data.example.com", Some("example.com")).is_err());
        for bad in [
            "http://data.example.com",
            "https://a.com/x",
            "https://u:p@a.com",
            "data",
            "",
        ] {
            assert!(parse(bad, None).is_err(), "{bad}");
        }
    }

    #[test]
    fn urls_and_nulls() {
        let dataset = |extra: Value| {
            let mut record = json!({ "$type": DATASET_COLLECTION, "name": "a",
                "locations": [{ "type": "https", "url": "https://a.com/b" }],
                "createdAt": "2026-10-02T18:12:00+02:00" });
            for (key, value) in extra.as_object().unwrap() {
                record[key] = value.clone();
            }
            DatasetRecord::parse(record, None)
        };
        let at = |kind: &str, url: &str| {
            dataset(json!({ "locations": [{ "type": kind, "url": url }] })).is_ok()
        };
        assert!(at("https", "http://127.0.0.1:9000/x") && at("gate", "http://localhost:1"));
        assert!(!at("https", "http://127.0.0.1.evil.com/x"));
        assert!(!at("https", "https://a.com/x?sig=1") && !at("gate", "file:///etc/passwd"));
        assert!(dataset(json!({ "title": null })).is_err());
        assert!(dataset(json!({ "title": "é".repeat(200) })).is_ok());
        assert!(dataset(json!({ "readme": "é".repeat(25_001) })).is_err());
        assert!(dataset(json!({ "createdAt": "2026-10-02 18:12:00Z" })).is_err());
    }

    #[test]
    fn loopback() {
        for (url, expected) in [
            ("http://localhost:3000", true),
            ("https://localhost", true),
            ("https://a.localhost.", true),
            ("http://127.0.0.1", true),
            ("https://127.8.8.8/x", true),
            ("https://0.0.0.0", true),
            ("https://[::1]", true),
            ("https://[::ffff:127.0.0.1]", true),
            ("https://localhost.example.com", false),
            ("https://1.1.1.1", false),
        ] {
            assert_eq!(is_loopback(&Url::parse(url).unwrap()), expected, "{url}");
        }
    }

    #[test]
    fn a_space_is_named_after_its_dataset() {
        let space = SpaceId {
            owner: "did:web:a.com".parse().unwrap(),
            dataset: "usbr".parse().unwrap(),
        };
        assert_eq!(
            space.to_string(),
            format!("at:space/did:web:a.com/{DATASET_COLLECTION}/usbr")
        );
    }
}
