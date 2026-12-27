//! Python exceptions for igloo-core's errors.

use igloo_core::Error;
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
    "A dataset or file does not exist, or you do not have access to it."
);

pub fn raise(error: Error) -> PyErr {
    let root = error.root();
    let mut message = root.to_string();
    if let Some(hint) = root.hint() {
        message = format!("{message} {hint}");
    }
    match root {
        Error::FileNotFound(_) => NotFound::new_err(message),
        root if root.code() == Some("NotFound") => NotFound::new_err(message),
        Error::DifferentColumns { .. } => IglooError::new_err(format!(
            "{message}; choose files that belong together with files="
        )),
        _ => IglooError::new_err(message),
    }
}
