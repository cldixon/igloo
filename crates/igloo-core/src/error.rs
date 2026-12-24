//! The one error type of this crate.

use crate::name::{Did, Handle};

/// Shorthand for results of this crate.
pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Why a location did not provide something. Kept per dataset, so tools can report locations that
/// are down or serve corrupt bytes even when a read succeeded from another one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocationProblem {
    /// The location's URL, as written in the record.
    pub location: String,
    /// What was being fetched: a file path, or `manifest`.
    pub what: String,
    pub kind: ProblemKind,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProblemKind {
    /// The location served bytes that do not match their hash.
    Corrupt,
    /// The location does not have the object, or refused it.
    Missing,
    /// The location could not be reached or answered with an error.
    Unavailable,
}

impl std::fmt::Display for LocationProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({}): {}", self.location, self.what, self.message)
    }
}

/// Everything that can go wrong. Messages are written for people; match on the variant in code.
///
/// Messages never contain a signed link's signature or a token: URLs lose their query string.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("invalid name {input:?}: {reason}")]
    InvalidName { input: String, reason: String },

    #[error("invalid hash {0:?}: expected 64 lowercase hex characters")]
    InvalidHash(String),

    #[error("invalid time {0:?}: expected RFC 3339 with an offset")]
    InvalidTime(String),

    #[error("invalid {collection} record: {reason}")]
    InvalidRecord {
        collection: &'static str,
        reason: String,
    },

    #[error("invalid manifest: {0}")]
    InvalidManifest(String),

    #[error("invalid URL {url:?}: {reason}")]
    InvalidUrl { url: String, reason: String },

    #[error("invalid range {start}..{end} for a file of {size} bytes")]
    InvalidRange { start: u64, end: u64, size: u64 },

    #[error("could not resolve the handle {0}")]
    HandleNotFound(Handle),

    /// The DID document does not list the handle, so the handle's claim is one-sided.
    #[error("{handle} points to {did}, but that account does not claim the handle")]
    HandleMismatch { handle: Handle, did: Did },

    #[error("no DID document found for {0}")]
    DidNotFound(Did),

    #[error("the DID document of {0} has no usable PDS endpoint")]
    NoPds(Did),

    /// Deliberately the same for a dataset that is missing and one the reader may not see.
    #[error("{0}: not found, or you do not have access")]
    NotFound(String),

    #[error("{0} has no published version yet")]
    NoVersions(String),

    #[error("{name} has no version {version}")]
    VersionNotFound { name: String, version: u64 },

    #[error("the dataset has no file {0:?}")]
    FileNotFound(String),

    #[error("{url} answered {status}{}", .message.as_ref().map(|m| format!(": {m}")).unwrap_or_default())]
    Http {
        url: String,
        status: u16,
        message: Option<String>,
    },

    /// Too many requests (429). `retry_after` is how long the service asks to wait.
    #[error(
        "{url} is getting too many requests from here; try again {}",
        .retry_after.map_or("in a minute".into(), |wait| format!("in {} s", wait.as_secs().max(1)))
    )]
    RateLimited {
        url: String,
        retry_after: Option<std::time::Duration>,
    },

    #[error("could not reach {url}: {message}")]
    Network { url: String, message: String },

    #[error("unexpected answer from {url}: {reason}")]
    InvalidResponse { url: String, reason: String },

    #[error("{url} does not support range requests")]
    RangeUnsupported { url: String },

    /// Bytes did not match the hash they were supposed to have.
    #[error("{what} failed verification: {reason}")]
    Verification { what: String, reason: String },

    /// Part of a large file was asked for and there is no way to verify just that part.
    #[error(
        "{path} is {size} bytes and has no partial-read data, so part of it cannot be verified \
         without fetching all of it (limit {limit} bytes); raise the limit, download the file, or \
         read it unverified"
    )]
    PartialReadUnavailable { path: String, size: u64, limit: u64 },

    #[error("no location could provide {what}: {}", list_problems(.problems))]
    AllLocationsFailed {
        what: String,
        problems: Vec<LocationProblem>,
    },

    /// The instance or PDS does not accept the token or session (401).
    #[error("{url} did not accept the sign-in: {message}")]
    Unauthorized { url: String, message: String },

    /// The token is good but does not allow this (403).
    #[error("{url} refused: {message}")]
    Forbidden { url: String, message: String },

    /// The instance's bucket key can only read, so files must already be in the bucket.
    #[error(
        "the instance's bucket is read-only, so it takes no uploads; put the files in the bucket \
         yourself and publish them in place (igloo publish s3://bucket/prefix)"
    )]
    ReadOnly,

    /// The instance does not take uploads from this account.
    #[error("the instance has uploads turned off: {0}")]
    UploadsOff(String),

    /// Another version was published meanwhile.
    #[error("another version was published meanwhile; the next version is {expected}")]
    VersionConflict { expected: u64 },

    /// The bucket has other bytes where an upload would go, and nothing is ever overwritten.
    #[error(
        "the instance's bucket already has a different file where this one would go, and igloo \
         never overwrites one, so nothing was published; if an earlier upload broke off, delete \
         that object from the bucket and publish again ({0})"
    )]
    KeyTaken(String),

    /// Any other refusal of an instance's tool API.
    #[error("{url} answered {status} {code}: {message}")]
    Instance {
        url: String,
        status: u16,
        code: String,
        message: String,
    },

    /// There is no usable sign-in for what was asked.
    #[error("{0}")]
    SignIn(String),

    /// Several files were to be read as one table, and are not alike.
    #[cfg(feature = "arrow")]
    #[error(
        "the files do not have the same columns ({path:?} differs from {first:?}), so they cannot \
         be read as one table"
    )]
    DifferentColumns { first: String, path: String },

    #[error("{0}")]
    Unsupported(String),

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[cfg(feature = "arrow")]
    #[error(transparent)]
    Arrow(#[from] arrow_schema::ArrowError),

    #[cfg(feature = "arrow")]
    #[error(transparent)]
    Parquet(#[from] parquet::errors::ParquetError),
}

fn list_problems(problems: &[LocationProblem]) -> String {
    if problems.is_empty() {
        return "the dataset lists no usable location".into();
    }
    problems
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("; ")
}

impl Error {
    pub(crate) fn verification(what: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::Verification {
            what: what.into(),
            reason: reason.into(),
        }
    }

    /// The error of this crate that is at the bottom of this one. Table readers wrap the errors of
    /// the files they read, so match on this rather than on the error itself.
    pub fn root(&self) -> &Self {
        let mut found = self;
        let mut next: Option<&(dyn std::error::Error + 'static)> = Some(self);
        while let Some(error) = next {
            let ours = error.downcast_ref::<Self>();
            found = ours.unwrap_or(found);
            // `source` of these skips the wrapped error itself when it has no source of its own.
            next = match ours {
                #[cfg(feature = "arrow")]
                Some(Self::Parquet(inner)) => Some(inner),
                #[cfg(feature = "arrow")]
                Some(Self::Arrow(inner)) => Some(inner),
                _ => error.source(),
            };
        }
        found
    }

    /// Worth trying the same request again after a pause.
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Network { .. } | Self::RateLimited { .. } => true,
            Self::Http { status, .. } | Self::Instance { status, .. } => {
                matches!(status, 408 | 425 | 500 | 502 | 503 | 504)
            }
            _ => false,
        }
    }

    pub(crate) fn problem_kind(&self) -> ProblemKind {
        match self {
            Self::Verification { .. } | Self::InvalidManifest(_) => ProblemKind::Corrupt,
            Self::NotFound(_)
            | Self::Http {
                status: 403 | 404 | 410,
                ..
            } => ProblemKind::Missing,
            _ => ProblemKind::Unavailable,
        }
    }
}

#[cfg(all(test, feature = "arrow"))]
mod tests {
    use super::*;

    #[test]
    fn finds_the_error_inside_table_errors() {
        let cause = || Box::new(Error::FileNotFound("a".into()));
        for wrapped in [
            Error::Parquet(parquet::errors::ParquetError::External(cause())),
            Error::Arrow(arrow_schema::ArrowError::ExternalError(cause())),
        ] {
            assert!(matches!(wrapped.root(), Error::FileNotFound(_)));
        }
        let plain = Error::Arrow(arrow_schema::ArrowError::DivideByZero);
        assert!(matches!(plain.root(), Error::Arrow(_)));
    }
}
