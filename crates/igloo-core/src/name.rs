//! Dataset names: `<authority>/<dataset>[@<ref>]` (spec section 1), and the small validated string
//! types the rest of the crate is built from.

use std::{borrow::Cow, fmt, str::FromStr};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::hash::Sha256;

/// The largest integer every JSON implementation reads exactly (2^53 - 1). Version numbers and
/// sizes stay within it, because half of Igloo is TypeScript.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

macro_rules! string_type {
    ($(#[$doc:meta])* $name:ident, $check:expr, $reason:literal) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> String {
                value.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = Error;
            fn try_from(value: String) -> Result<Self> {
                value.parse()
            }
        }

        impl FromStr for $name {
            type Err = Error;
            fn from_str(value: &str) -> Result<Self> {
                let check: fn(&str) -> Option<Cow<'_, str>> = $check;
                match check(value) {
                    Some(value) => Ok(Self(value.into_owned())),
                    None => Err(Error::InvalidName { input: value.into(), reason: $reason.into() }),
                }
            }
        }
    };
}

string_type!(
    /// An AT Protocol DID: `did:plc:<24 base32 characters>` or `did:web:<host>`.
    Did,
    |s| is_did(s).then_some(Cow::Borrowed(s)),
    "expected did:plc:… or did:web:…"
);

string_type!(
    /// An AT Protocol handle, kept in lowercase (handles are case-insensitive).
    Handle,
    |s| is_handle(s).then(|| if s.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(s.to_ascii_lowercase())
    } else {
        Cow::Borrowed(s)
    }),
    "expected a handle such as example.com"
);

string_type!(
    /// A dataset's short name: `^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`.
    Slug,
    |s| is_slug(s).then_some(Cow::Borrowed(s)),
    "a dataset name is 1 to 64 of a-z 0-9 . _ - and starts and ends with a letter or digit"
);

fn is_slug(s: &str) -> bool {
    let edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let bytes = s.as_bytes();
    matches!((bytes.first(), bytes.last()), (Some(a), Some(z)) if edge(*a) && edge(*z))
        && bytes.len() <= 64
        && bytes
            .iter()
            .all(|b| edge(*b) || matches!(b, b'.' | b'_' | b'-'))
}

fn is_domain_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

fn is_handle(s: &str) -> bool {
    let mut labels = 0;
    s.len() <= 253
        && s.split('.').inspect(|_| labels += 1).all(is_domain_label)
        && labels >= 2
        && s.rsplit('.')
            .next()
            .is_some_and(|tld| tld.as_bytes()[0].is_ascii_alphabetic())
}

fn is_did(s: &str) -> bool {
    if let Some(id) = s.strip_prefix("did:plc:") {
        return id.len() == 24 && id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'));
    }
    let Some(host) = s.strip_prefix("did:web:") else {
        return false;
    };
    // AT Protocol allows only a host, with a port (`%3A3000`) for local development.
    let (host, port) = match host.split_once("%3A") {
        Some((host, port)) => (host, Some(port)),
        None => (host, None),
    };
    port.is_none_or(|p| host == "localhost" && p.parse::<u16>().is_ok_and(|n| n > 0))
        && host.len() <= 253
        && !host.bytes().any(|b| b.is_ascii_uppercase())
        && (host == "localhost" || is_handle(host))
}

/// Who a dataset belongs to, as written in a name.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Authority {
    Handle(Handle),
    Did(Did),
}

impl fmt::Display for Authority {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Handle(h) => h.fmt(f),
            Self::Did(d) => d.fmt(f),
        }
    }
}

impl FromStr for Authority {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        if s.starts_with("did:") {
            s.parse().map(Self::Did)
        } else {
            s.parse().map(Self::Handle)
        }
    }
}

/// Which version of a dataset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Ref {
    #[default]
    Latest,
    Version(u64),
    /// A manifest hash. The only kind that can never change meaning.
    Manifest(Sha256),
}

impl fmt::Display for Ref {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Latest => f.write_str("latest"),
            Self::Version(n) => n.fmt(f),
            Self::Manifest(hash) => write!(f, "sha256:{hash}"),
        }
    }
}

impl FromStr for Ref {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        if s == "latest" {
            return Ok(Self::Latest);
        }
        if let Some(hash) = s.strip_prefix("sha256:") {
            return hash.parse().map(Self::Manifest);
        }
        // Digits only and no leading zero, so a ref has exactly one spelling.
        let canonical = !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit());
        match s.parse() {
            Ok(n) if canonical && n <= MAX_SAFE_INTEGER => Ok(Self::Version(n)),
            _ => Err(Error::InvalidName {
                input: s.into(),
                reason: "a ref is latest, a version number, or sha256:<64 hex>".into(),
            }),
        }
    }
}

/// A parsed dataset name. `Display` writes the canonical form, leaving out `@latest`.
///
/// ```
/// use igloo_core::name::{Name, Ref};
/// let name: Name = "lab.edu/water@3".parse()?;
/// assert_eq!(name.dataset.as_str(), "water");
/// assert_eq!(name.reference, Ref::Version(3));
/// assert_eq!(name.to_string(), "lab.edu/water@3");
/// # Ok::<(), igloo_core::Error>(())
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Name {
    pub authority: Authority,
    pub dataset: Slug,
    pub reference: Ref,
}

impl Name {
    /// The form that never changes meaning: a DID and a manifest hash.
    pub fn pinned(did: Did, dataset: Slug, manifest: Sha256) -> Self {
        Self {
            authority: Authority::Did(did),
            dataset,
            reference: Ref::Manifest(manifest),
        }
    }

    pub fn is_pinned(&self) -> bool {
        matches!(
            (&self.authority, &self.reference),
            (Authority::Did(_), Ref::Manifest(_))
        )
    }
}

impl fmt::Display for Name {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.authority, self.dataset)?;
        match self.reference {
            Ref::Latest => Ok(()),
            reference => write!(f, "@{reference}"),
        }
    }
}

impl FromStr for Name {
    type Err = Error;
    fn from_str(input: &str) -> Result<Self> {
        let parse = || {
            let (authority, rest) = input.split_once('/').ok_or_else(|| Error::InvalidName {
                input: input.into(),
                reason: "expected <handle or did>/<dataset>[@<ref>]".into(),
            })?;
            let (dataset, reference) = match rest.split_once('@') {
                Some((dataset, reference)) => (dataset, reference.parse()?),
                None => (rest, Ref::Latest),
            };
            Ok(Self {
                authority: authority.parse()?,
                dataset: dataset.parse()?,
                reference,
            })
        };
        // Report the whole name, not just the part that failed.
        parse().map_err(|e| match e {
            Error::InvalidName { reason, .. } => Error::InvalidName {
                input: input.into(),
                reason,
            },
            other => Error::InvalidName {
                input: input.into(),
                reason: other.to_string(),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_fixtures() {
        let fixtures: serde_json::Value =
            serde_json::from_str(include_str!("../../../spec/fixtures/names.json")).unwrap();
        for case in fixtures["valid"].as_array().unwrap() {
            let name: Name = case["input"].as_str().unwrap().parse().unwrap();
            assert_eq!(name.authority.to_string(), case["authority"]);
            assert_eq!(name.dataset.as_str(), case["dataset"]);
            let expected = &case["ref"];
            match name.reference {
                Ref::Latest => assert_eq!(expected["kind"], "latest"),
                Ref::Version(n) => assert_eq!(expected["version"], n),
                Ref::Manifest(hash) => assert_eq!(expected["sha256"], hash.to_string()),
            }
            assert_eq!(
                name.to_string().parse::<Name>().unwrap(),
                name,
                "round trip"
            );
        }
        for input in fixtures["invalid"].as_array().unwrap() {
            let input = input.as_str().unwrap();
            assert!(input.parse::<Name>().is_err(), "{input} should be rejected");
        }
    }

    #[test]
    fn more_edges() {
        for bad in [
            "",
            "/",
            "@",
            "a.b/c@latest@2",
            "a.b/c@03",
            "a.b/c@+3",
            "a.b/c@9007199254740992",
            "a..b/c",
            "-a.b/c",
            "a.1b/c",
            "did:key:z6Mk/c",
            "did:web:a.com:path/c",
            "did:web:/c",
            "did:web:Example.com/c",
            "é.com/c",
            "a.b/é",
            "a.b /c",
            "did:web:a.com%3A80/c",
        ] {
            assert!(bad.parse::<Name>().is_err(), "{bad} should be rejected");
        }
        assert_eq!(
            "LAB.Edu/water".parse::<Name>().unwrap().to_string(),
            "lab.edu/water"
        );
        assert!("did:web:localhost%3A3000/c".parse::<Name>().is_ok());
        let pinned = Name::pinned(
            "did:web:a.com".parse().unwrap(),
            "c".parse().unwrap(),
            "aa".repeat(32).parse().unwrap(),
        );
        assert!(pinned.is_pinned() && pinned.to_string().parse::<Name>().unwrap().is_pinned());
    }
}
