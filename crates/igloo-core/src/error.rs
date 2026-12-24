//! The one error type of this crate.

use std::time::Duration;

/// Shorthand for results of this crate.
pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Everything that can go wrong. Messages are written for people; match on the variant in code.
///
/// Messages name a server only by its host: a signed link, a share link and a token never appear.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// A name, address or path that cannot be one.
    #[error("{0}")]
    InvalidName(String),

    /// An instance said no, in its own words.
    #[error("{message}")]
    Api {
        host: String,
        status: u16,
        /// Such as `NotFound` or `ReadOnly`.
        code: String,
        message: String,
        hint: Option<String>,
        /// What a bucket check found, with `CheckFailed`.
        check: Option<Box<crate::api::CheckResult>>,
    },

    #[error(
        "{host} is getting too many requests from here; try again {}",
        .retry_after.map_or("in a minute".into(), |wait| format!("in {} s", wait.as_secs().max(1)))
    )]
    RateLimited {
        host: String,
        retry_after: Option<Duration>,
    },

    #[error("could not reach {host}: {message}")]
    Network { host: String, message: String },

    #[error("unexpected answer from {host}: {reason}")]
    UnexpectedAnswer { host: String, reason: String },

    /// The bucket refused a signed link.
    #[error("the bucket at {host} answered {status}{}", .code.as_ref().map(|c| format!(" {c}")).unwrap_or_default())]
    Bucket {
        host: String,
        status: u16,
        code: Option<String>,
    },

    /// There is no usable sign-in, or no instance to use.
    #[error("{0}")]
    SignIn(String),

    #[error("the dataset has no file {0:?}")]
    FileNotFound(String),

    #[error("{0} changed while it was being read; try again")]
    Changed(String),

    /// Several files were to be read as one table, and are not alike.
    #[error("{path} does not have the same columns as {first}, so they are not one table")]
    DifferentColumns { first: String, path: String },

    #[error("{0}")]
    Unsupported(String),

    /// SQL that cannot run, or failed.
    #[error("{0}")]
    Sql(String),

    #[error("{path}: {error}")]
    File { path: String, error: std::io::Error },

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error(transparent)]
    Arrow(#[from] arrow_schema::ArrowError),

    #[error(transparent)]
    Parquet(#[from] parquet::errors::ParquetError),
}

impl Error {
    /// What to do about it, if something is known.
    pub fn hint(&self) -> Option<&str> {
        match self {
            Self::Api { hint, .. } => hint.as_deref(),
            _ => None,
        }
    }

    /// The instance's code for the error, such as `NotFound`.
    pub fn code(&self) -> Option<&str> {
        match self {
            Self::Api { code, .. } => Some(code),
            _ => None,
        }
    }

    /// The error of this crate at the bottom of this one. Table readers wrap the errors of the
    /// files they read.
    pub fn root(&self) -> &Self {
        find(self).unwrap_or(self)
    }

    /// Worth trying the same request again after a pause.
    pub(crate) fn is_transient(&self) -> bool {
        match self {
            Self::Network { .. } => true,
            Self::Api { status, .. } | Self::Bucket { status, .. } => {
                matches!(status, 408 | 425 | 500 | 502 | 503 | 504)
            }
            _ => false,
        }
    }

    pub(crate) fn file(path: &std::path::Path, error: std::io::Error) -> Self {
        Self::File {
            path: path.display().to_string(),
            error,
        }
    }
}

/// The deepest error of this crate among an error and its causes.
pub(crate) fn find<'a>(error: &'a (dyn std::error::Error + 'static)) -> Option<&'a Error> {
    use arrow_schema::ArrowError;
    use datafusion::error::DataFusionError;
    use parquet::errors::ParquetError;
    let mut found = None;
    let mut next = Some(error);
    while let Some(error) = next {
        let ours = error.downcast_ref::<Error>();
        found = ours.or(found);
        // `source` of a transparent error skips the wrapped one, and some boxed errors are wrapped
        // in an Arc or have no source, so look inside the known ones.
        next = match ours {
            Some(Error::Parquet(inner)) => Some(inner),
            Some(Error::Arrow(inner)) => Some(inner),
            _ => match (
                error.downcast_ref::<DataFusionError>(),
                error.downcast_ref::<ParquetError>(),
                error.downcast_ref::<ArrowError>(),
                error.downcast_ref::<object_store::Error>(),
            ) {
                (Some(DataFusionError::External(inner)), ..) => Some(&**inner),
                (Some(DataFusionError::Shared(inner)), ..) => Some(&**inner),
                (Some(DataFusionError::ParquetError(inner)), ..) => Some(&**inner),
                (Some(DataFusionError::ArrowError(inner, _)), ..) => Some(&**inner),
                (Some(DataFusionError::ObjectStore(inner)), ..) => Some(&**inner),
                (Some(DataFusionError::Context(_, inner)), ..) => Some(&**inner),
                (_, Some(ParquetError::External(inner)), ..) => Some(&**inner),
                (_, _, Some(ArrowError::ExternalError(inner)), _) => Some(&**inner),
                (_, _, _, Some(object_store::Error::Generic { source, .. })) => Some(&**source),
                _ => error.source(),
            },
        };
    }
    found
}
