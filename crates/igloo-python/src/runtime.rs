//! The Tokio runtime all calls share.

use std::{
    pin::pin,
    sync::{Mutex, PoisonError},
    time::Duration,
};

use pyo3::prelude::*;

use crate::errors::{IglooError, raise};

/// How often a waiting call looks whether Ctrl-C was pressed.
const SIGNALS: Duration = Duration::from_millis(100);

/// A handle to the process's runtime.
#[derive(Clone, Copy)]
pub struct Runtime {
    tokio: &'static tokio::runtime::Runtime,
    process: u32,
}

/// The newest runtime. After a fork, its threads exist only in the parent, so the child starts its
/// own. The old one is leaked: dropping it would wait for those threads.
static CURRENT: Mutex<Option<Runtime>> = Mutex::new(None);

impl Runtime {
    pub fn current() -> PyResult<Self> {
        let mut current = CURRENT.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(runtime) = *current
            && runtime.process == std::process::id()
        {
            return Ok(runtime);
        }
        let tokio = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("igloo")
            .build()?;
        Ok(*current.insert(Self {
            tokio: Box::leak(Box::new(tokio)),
            process: std::process::id(),
        }))
    }

    /// Run a future to its end without holding the interpreter. Ctrl-C drops it.
    pub fn wait<T: Send>(
        self,
        py: Python<'_>,
        future: impl Future<Output = igloo_core::Result<T>> + Send,
    ) -> PyResult<T> {
        self.check()?;
        let mut future = pin!(future);
        loop {
            let step = async { tokio::time::timeout(SIGNALS, &mut future).await };
            match py.detach(|| self.tokio.block_on(step)) {
                Ok(result) => return result.map_err(raise),
                Err(_) => py.check_signals()?,
            }
        }
    }

    /// Run a future to its end, from any thread, whether or not it holds the interpreter.
    pub fn block_on<F: Future>(self, future: F) -> F::Output {
        self.tokio.block_on(future)
    }

    pub fn check(self) -> PyResult<()> {
        if self.process == std::process::id() {
            return Ok(());
        }
        Err(IglooError::new_err(
            "this dataset was opened before the process forked; open it again in this process",
        ))
    }
}
