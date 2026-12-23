//! Python exceptions for igloo-core's errors.

use igloo_core::{Error, ProblemKind};
use pyo3::{PyErr, create_exception, exceptions::PyException};

create_exception!(
    igloo,
    IglooError,
    PyException,
    "Something in Igloo went wrong."
);
create_exception!(
    igloo,
    NotFound,
    IglooError,
    "A handle, dataset, version or file does not exist, or you do not have access to it."
);
create_exception!(
    igloo,
    VerificationError,
    IglooError,
    "No location could provide bytes that match the published hashes."
);

pub fn raise(error: Error) -> PyErr {
    let message = error.to_string();
    match root(&error) {
        Error::NotFound(_)
        | Error::FileNotFound(_)
        | Error::VersionNotFound { .. }
        | Error::NoVersions(_)
        | Error::HandleNotFound(_)
        | Error::DidNotFound(_) => NotFound::new_err(message),
        Error::Verification { .. } => VerificationError::new_err(message),
        Error::AllLocationsFailed { problems, .. }
            if problems.iter().any(|p| p.kind == ProblemKind::Corrupt) =>
        {
            VerificationError::new_err(message)
        }
        Error::Io(io) if io.raw_os_error().is_some() => {
            std::io::Error::from_raw_os_error(io.raw_os_error().unwrap_or_default()).into()
        }
        _ => IglooError::new_err(message),
    }
}

/// The error that a table reader was given and wrapped.
// TODO: this belongs in igloo-core, as `Error::root`.
fn root(error: &Error) -> &Error {
    let mut found = error;
    let mut next: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(error) = next {
        if let Some(error) = error.downcast_ref::<Error>() {
            found = error;
        }
        // `source` of these skips the wrapped error itself when it has no source of its own.
        next = match error.downcast_ref::<Error>() {
            Some(Error::Parquet(inner)) => Some(inner),
            Some(Error::Arrow(inner)) => Some(inner),
            _ => error.source(),
        };
    }
    found
}
