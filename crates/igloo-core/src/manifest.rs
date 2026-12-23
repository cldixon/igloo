//! Version manifests (spec section 3): the list of a version's files and their hashes.
//!
//! A manifest's identity is the sha256 of its exact bytes. Keep the bytes you received; do not
//! write a parsed manifest back and expect the same hash.

use std::{
    collections::BTreeSet,
    fmt,
    str::FromStr,
    sync::{Mutex, PoisonError},
};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{Error, Result};
use crate::hash::{Blake3, Sha256, outboard_size};
use crate::name::{Did, Slug};
use crate::record::{ManifestRef, Timestamp, check_integer, check_version, present};

/// The format version this crate reads and writes.
pub const FORMAT_VERSION: u64 = 1;
/// The largest manifest anyone may write.
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const MAX_COLUMNS: usize = 2000;
const MAX_PATH_BYTES: usize = 1024;

/// One version of a dataset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Format version: [`FORMAT_VERSION`].
    pub igloo: u64,
    pub owner: Did,
    pub dataset: Slug,
    pub version: u64,
    pub created_at: Timestamp,
    /// Sorted by path, in byte order. [`Manifest::to_bytes`] sorts for you.
    pub files: Vec<FileEntry>,
}

/// One file of a version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    /// What people see: relative, `/`-separated.
    pub path: String,
    /// Object key relative to a location's root.
    pub key: String,
    pub size: u64,
    pub sha256: Sha256,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub blake3: Option<Blake3>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub outboard: Option<OutboardRef>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub format: Option<Format>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub rows: Option<u64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub schema: Option<Vec<Column>>,
}

/// Where a file's outboard is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboardRef {
    pub key: String,
    pub size: u64,
}

/// A column's name and DuckDB type.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub column_type: String,
}

/// A file's format. Igloo can measure and scan the named ones; any other is just a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
#[non_exhaustive]
pub enum Format {
    Parquet,
    Csv,
    Tsv,
    Json,
    Jsonl,
    Arrow,
    /// A format this version does not know. Parse a string to make one.
    Other(OtherFormat),
}

/// The name of a format this version does not know: 1 to 32 of `a-z 0-9`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct OtherFormat(&'static str);

impl OtherFormat {
    /// Names are kept for the life of the program, so that a [`Format`] stays a small copyable
    /// value. There are few in practice; past a limit, more are all called `other`, so that hostile
    /// manifests cannot use up memory.
    fn new(name: &str) -> Self {
        static NAMES: Mutex<BTreeSet<&'static str>> = Mutex::new(BTreeSet::new());
        let mut names = NAMES.lock().unwrap_or_else(PoisonError::into_inner);
        Self(match names.get(name) {
            Some(known) => known,
            None if names.len() >= 4096 => "other",
            None => {
                let name: &'static str = Box::leak(name.into());
                names.insert(name);
                name
            }
        })
    }
}

impl FromStr for Format {
    type Err = Error;
    fn from_str(name: &str) -> Result<Self> {
        let valid = (1..=32).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
        if !valid {
            return Err(Error::InvalidManifest(format!(
                "{name:?} is not a format name: 1 to 32 of a-z 0-9"
            )));
        }
        Ok(match name {
            "parquet" => Self::Parquet,
            "csv" => Self::Csv,
            "tsv" => Self::Tsv,
            "json" => Self::Json,
            "jsonl" => Self::Jsonl,
            "arrow" => Self::Arrow,
            other => Self::Other(OtherFormat::new(other)),
        })
    }
}

impl TryFrom<String> for Format {
    type Error = Error;
    fn try_from(name: String) -> Result<Self> {
        name.parse()
    }
}

impl From<Format> for String {
    fn from(format: Format) -> String {
        format.as_str().into()
    }
}

impl Format {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Parquet => "parquet",
            Self::Csv => "csv",
            Self::Tsv => "tsv",
            Self::Json => "json",
            Self::Jsonl => "jsonl",
            Self::Arrow => "arrow",
            Self::Other(OtherFormat(name)) => name,
        }
    }

    /// Guess from a path's extension.
    pub fn from_path(path: &str) -> Option<Self> {
        let (_, extension) = path.rsplit('/').next()?.rsplit_once('.')?;
        Some(match extension.to_ascii_lowercase().as_str() {
            "parquet" | "pq" => Self::Parquet,
            "csv" => Self::Csv,
            "tsv" => Self::Tsv,
            "json" => Self::Json,
            "jsonl" | "ndjson" => Self::Jsonl,
            "arrow" => Self::Arrow,
            _ => return None,
        })
    }
}

impl fmt::Display for Format {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What a version record says about its manifest.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Summary {
    pub files: u64,
    pub bytes: u64,
    /// Sum over the files that report rows; `None` when none do.
    pub rows: Option<u64>,
    /// Distinct, in first-seen order.
    pub formats: Vec<Format>,
    /// Union by column name in first-seen order, at most 200. The first type seen wins.
    pub columns: Vec<Column>,
}

impl Manifest {
    /// Parse and validate. Call [`parse_verified`](Self::parse_verified) on bytes from a location.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(Error::InvalidManifest("it is over 64 MiB".into()));
        }
        // Look at the format version first, so a newer format gets a helpful message.
        #[derive(Deserialize)]
        struct Head {
            igloo: serde_json::Value,
        }
        let invalid = |e: serde_json::Error| Error::InvalidManifest(e.to_string());
        let head: Head = serde_json::from_slice(bytes).map_err(invalid)?;
        if head.igloo != FORMAT_VERSION {
            return Err(Error::InvalidManifest(unknown_version(&head.igloo)));
        }
        let manifest: Self = serde_json::from_slice(bytes).map_err(invalid)?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Check bytes against their hash (and size, when known) before parsing them.
    pub fn parse_verified(bytes: &[u8], sha256: Sha256, size: Option<u64>) -> Result<Self> {
        let what = || format!("manifest {sha256}");
        if size.is_some_and(|size| size != bytes.len() as u64) {
            return Err(Error::verification(what(), "it has the wrong size"));
        }
        if Sha256::of(bytes) != sha256 {
            return Err(Error::verification(what(), "its sha256 does not match"));
        }
        Self::parse(bytes)
    }

    /// Check everything the spec says.
    pub fn validate(&self) -> Result<()> {
        self.check(true).map_err(Error::InvalidManifest)
    }

    fn check(&self, sorted: bool) -> Result<(), String> {
        if self.igloo != FORMAT_VERSION {
            return Err(unknown_version(&self.igloo));
        }
        check_version(self.version)?;
        if !(1..=MAX_FILES).contains(&self.files.len()) {
            return Err(format!(
                "it has {} files, expected 1 to 100,000",
                self.files.len()
            ));
        }
        for file in &self.files {
            file.check()
                .map_err(|reason| format!("file {:?}: {reason}", file.path))?;
        }
        if sorted {
            for pair in self.files.windows(2) {
                match pair[0].path.as_bytes().cmp(pair[1].path.as_bytes()) {
                    std::cmp::Ordering::Less => {}
                    std::cmp::Ordering::Equal => {
                        return Err(format!("the path {:?} appears twice", pair[0].path));
                    }
                    std::cmp::Ordering::Greater => {
                        return Err(format!("{:?} is out of order", pair[1].path));
                    }
                }
            }
        }
        Ok(())
    }

    /// Validate and write, with files sorted. The same content always gives the same bytes:
    /// compact JSON, keys in the spec's order.
    pub fn to_bytes(&self) -> Result<Vec<u8>> {
        let mut sorted = self.clone();
        sorted
            .files
            .sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        sorted.validate()?;
        let bytes =
            serde_json::to_vec(&sorted).map_err(|e| Error::InvalidManifest(e.to_string()))?;
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(Error::InvalidManifest("it is over 64 MiB".into()));
        }
        Ok(bytes)
    }

    /// The file at `path`.
    pub fn file(&self, path: &str) -> Option<&FileEntry> {
        self.files.iter().find(|file| file.path == path)
    }

    /// Counts and columns for the version record.
    pub fn summarize(&self) -> Summary {
        let mut summary = Summary {
            files: self.files.len() as u64,
            ..Default::default()
        };
        let mut seen = std::collections::HashSet::new();
        for file in &self.files {
            summary.bytes = summary.bytes.saturating_add(file.size);
            if let Some(rows) = file.rows {
                summary.rows = Some(summary.rows.unwrap_or(0).saturating_add(rows));
            }
            if let Some(format) = file.format
                && !summary.formats.contains(&format)
            {
                summary.formats.push(format);
            }
            for column in file.schema.iter().flatten() {
                if summary.columns.len() < 200 && seen.insert(&column.name) {
                    summary.columns.push(column.clone());
                }
            }
        }
        summary
    }
}

/// The reference to these manifest bytes that records carry.
pub fn manifest_ref(bytes: &[u8]) -> ManifestRef {
    ManifestRef {
        sha256: Sha256::of(bytes),
        size: bytes.len() as u64,
    }
}

fn unknown_version(found: &impl fmt::Display) -> String {
    format!("it uses format version {found}, and this software reads version {FORMAT_VERSION}")
}

impl FileEntry {
    fn check(&self) -> Result<(), String> {
        check_path(&self.path).map_err(|reason| format!("its path {reason}"))?;
        check_path(&self.key).map_err(|reason| format!("its key {reason}"))?;
        check_integer("size", self.size)?;
        check_integer("rows", self.rows.unwrap_or(0))?;
        if let Some(outboard) = &self.outboard {
            check_path(&outboard.key).map_err(|reason| format!("its outboard key {reason}"))?;
            check_integer("outboard.size", outboard.size)?;
        }
        if self
            .schema
            .as_ref()
            .is_some_and(|schema| schema.len() > MAX_COLUMNS)
        {
            return Err("it has over 2000 columns".into());
        }
        Ok(())
    }

    /// What is needed to verify part of this file, if the manifest has all of it.
    pub(crate) fn partial(&self) -> Option<(Blake3, &OutboardRef)> {
        let outboard = self.outboard.as_ref()?;
        // One of the wrong size cannot be right, so treat the file as having none.
        (outboard.size == outboard_size(self.size) && outboard.size > 0)
            .then_some((self.blake3?, outboard))
    }
}

/// The rules for paths. Keys follow them too: a `..` in a key would climb out of a location's
/// root once it is part of a URL.
pub(crate) fn check_path(path: &str) -> Result<(), &'static str> {
    if path.is_empty() {
        return Err("is empty");
    }
    if path.len() > MAX_PATH_BYTES {
        return Err("is over 1024 bytes");
    }
    if path.chars().any(|c| c == '\\' || c.is_control()) {
        return Err("has a backslash or control character");
    }
    if path
        .split('/')
        .any(|segment| matches!(segment, "" | "." | ".."))
    {
        return Err("has an empty, \".\" or \"..\" segment");
    }
    Ok(())
}

/// Key of a manifest under a location's root.
pub fn manifest_key(sha256: &Sha256) -> String {
    format!("igloo/v1/manifests/{sha256}.json")
}

/// Key of a file uploaded through Igloo.
pub fn blob_key(sha256: &Sha256) -> String {
    let hex = sha256.to_string();
    format!("igloo/v1/blobs/{}/{hex}", &hex[..2])
}

/// Key of the outboard of the file with this BLAKE3 hash.
pub fn outboard_key(blake3: &Blake3) -> String {
    format!("igloo/v1/outboards/{blake3}.obao")
}

/// URL of `key` under the root of an `https` location, with each path segment percent-encoded.
///
/// ```
/// let url = igloo_core::manifest::object_url("https://pub.example.com/water/", "a b/c#1.csv")?;
/// assert_eq!(url.as_str(), "https://pub.example.com/water/a%20b/c%231.csv");
/// # Ok::<(), igloo_core::Error>(())
/// ```
pub fn object_url(root: &str, key: &str) -> Result<Url> {
    let invalid = |reason: String| Error::InvalidUrl {
        url: root.into(),
        reason,
    };
    check_path(key).map_err(|reason| invalid(format!("the key {key:?} {reason}")))?;
    let mut url = String::with_capacity(root.len() + key.len() + 1);
    url.push_str(root.trim_end_matches('/'));
    for segment in key.split('/') {
        url.push('/');
        for byte in segment.bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                    url.push(byte as char)
                }
                _ => url.push_str(&format!("%{byte:02X}")),
            }
        }
    }
    Url::parse(&url).map_err(|e| invalid(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &[u8] = include_bytes!("../../../spec/fixtures/manifest.valid.json");
    const VALID_SHA: &str = "d54c2abcdc34666562543dad148756e1c53d2109e18354494e49f60e206bc659";

    fn valid() -> Manifest {
        Manifest::parse(VALID).unwrap()
    }

    #[test]
    fn shared_fixtures() {
        let sha256 = VALID_SHA.parse().unwrap();
        let manifest = Manifest::parse_verified(VALID, sha256, Some(426)).unwrap();
        assert_eq!(manifest_ref(VALID), ManifestRef { sha256, size: 426 });
        assert_eq!(
            manifest.to_bytes().unwrap(),
            VALID,
            "the writer is byte-identical"
        );

        let data = include_bytes!("../../../spec/fixtures/data/flows.csv");
        assert_eq!(Sha256::of(data), manifest.files[0].sha256);
        assert_eq!(blob_key(&manifest.files[0].sha256), manifest.files[0].key);

        let invalid: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../spec/fixtures/manifest.invalid.json"))
                .unwrap();
        for case in invalid {
            let bytes = serde_json::to_vec(&case["manifest"]).unwrap();
            let result = Manifest::parse(&bytes);
            assert!(
                matches!(result, Err(Error::InvalidManifest(_))),
                "{}",
                case["why"]
            );
        }
    }

    #[test]
    fn lenient_fixtures() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../spec/fixtures/manifest.lenient.json"))
                .unwrap();
        for case in cases {
            let bytes = serde_json::to_vec(&case["manifest"]).unwrap();
            let manifest =
                Manifest::parse(&bytes).unwrap_or_else(|e| panic!("{}: {e}", case["why"]));
            assert_eq!(
                manifest.files[0].partial().is_some(),
                case["usableOutboard"],
                "{}",
                case["why"]
            );
        }
    }

    #[test]
    fn serialize_fixtures() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../spec/fixtures/manifest.serialize.json"
        ))
        .unwrap();
        for case in cases {
            // Out of order on purpose, so not `Manifest::parse`.
            let manifest: Manifest = serde_json::from_value(case["manifest"].clone()).unwrap();
            let bytes = manifest.to_bytes().unwrap();
            assert_eq!(std::str::from_utf8(&bytes).unwrap(), case["json"]);
            let reference = manifest_ref(&bytes);
            assert_eq!(reference.sha256.to_string(), case["sha256"]);
            assert_eq!(reference.size, case["size"]);
            let summary = Manifest::parse(&bytes).unwrap().summarize();
            let expected = &case["summary"];
            assert_eq!(summary.files, expected["files"]);
            assert_eq!(summary.bytes, expected["bytes"]);
            assert_eq!(summary.rows, expected["rows"].as_u64());
            let or_empty = |name: &str| match &expected[name] {
                serde_json::Value::Null => serde_json::json!([]),
                list => list.clone(),
            };
            assert_eq!(serde_json::json!(summary.formats), or_empty("formats"));
            assert_eq!(serde_json::json!(summary.columns), or_empty("columns"));
        }
    }

    #[test]
    fn formats_are_open() {
        let zarr: Format = "zarr".parse().unwrap();
        assert_eq!((zarr, zarr.as_str()), ("zarr".parse().unwrap(), "zarr"));
        assert_eq!("csv".parse::<Format>().unwrap(), Format::Csv);
        for bad in ["", "CSV", "a-b", &"a".repeat(33)] {
            assert!(bad.parse::<Format>().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn parse_verified_checks_bytes() {
        let sha256 = VALID_SHA.parse().unwrap();
        let mut bytes = VALID.to_vec();
        bytes[40] ^= 1;
        let corrupt = Manifest::parse_verified(&bytes, sha256, None);
        assert!(matches!(corrupt, Err(Error::Verification { .. })));
        assert!(Manifest::parse_verified(VALID, sha256, Some(425)).is_err());
    }

    #[test]
    fn writer_sorts_by_bytes_and_refuses_duplicates() {
        let mut manifest = valid();
        let file = |path: &str| FileEntry {
            path: path.into(),
            ..manifest.files[0].clone()
        };
        let files = vec![file("b"), file("a/z"), file("é"), file("a-1"), file("Z")];
        manifest.files = files;
        let written = Manifest::parse(&manifest.to_bytes().unwrap()).unwrap();
        let paths: Vec<_> = written.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["Z", "a-1", "a/z", "b", "é"]);
        manifest.files.push(manifest.files[0].clone());
        assert!(manifest.to_bytes().is_err());
    }

    #[test]
    fn hostile_paths_and_keys() {
        let too_long = "x".repeat(1025);
        for bad in [
            "..", "a/..", "../a", "./a", "a/", "/", "a\nb", "a\u{7f}", &too_long,
        ] {
            let mut manifest = valid();
            manifest.files[0].path = bad.into();
            assert!(manifest.validate().is_err(), "path {bad:?}");
            let mut manifest = valid();
            manifest.files[0].key = bad.into();
            assert!(manifest.validate().is_err(), "key {bad:?}");
            assert!(object_url("https://a.com", bad).is_err(), "url {bad:?}");
        }
        // An encoded ".." stays a literal name.
        let url = object_url("https://a.com/root", "%2e%2e/x").unwrap();
        assert_eq!(url.path(), "/root/%252e%252e/x");
    }

    #[test]
    fn summary() {
        let mut manifest = valid();
        let column = |name: &str, t: &str| Column {
            name: name.into(),
            column_type: t.into(),
        };
        manifest.files.push(FileEntry {
            path: "z.parquet".into(),
            size: 7,
            format: Some(Format::Parquet),
            rows: None,
            schema: Some(vec![column("flow", "DOUBLE"), column("day", "DATE")]),
            ..manifest.files[0].clone()
        });
        let summary = manifest.summarize();
        assert_eq!(
            (summary.files, summary.bytes, summary.rows),
            (2, 50, Some(2))
        );
        assert_eq!(summary.formats, [Format::Csv, Format::Parquet]);
        assert_eq!(
            summary.columns,
            [
                column("site", "VARCHAR"),
                column("flow", "BIGINT"),
                column("day", "DATE")
            ]
        );
        manifest.files[1].schema = Some((0..500).map(|n| column(&n.to_string(), "DATE")).collect());
        assert_eq!(manifest.summarize().columns.len(), 200);
    }
}
