//! `igloo._igloo`: the native half of the Python package. `python/igloo/` wraps it.
//!
//! Every call that waits lets other Python threads run, and stops on Ctrl-C.

mod errors;
mod runtime;
mod tables;

use igloo_core::{
    Cache, Client, Dataset, ReadOptions,
    arrow::{ScanOptions, scan_files},
    auth::Auth,
    hash::hash_reader,
};
use pyo3::{prelude::*, types::PyBytes};

use errors::raise;
use runtime::Runtime;
use tables::{Batch, Batches, Reader};

type PyFile = (
    String,
    u64,
    String,
    Option<String>,
    Option<u64>,
    Option<Vec<(String, String)>>,
);

/// One version of a dataset.
#[pyclass(name = "Dataset", module = "igloo._igloo", frozen)]
struct PyDataset {
    dataset: Dataset,
    options: ReadOptions,
    runtime: Runtime,
}

#[pyfunction]
fn open_dataset(py: Python<'_>, name: String, verify: bool, cache: bool) -> PyResult<PyDataset> {
    let runtime = Runtime::current()?;
    // A client per call: it follows the environment, and whoever is signed in by now.
    let (dataset, problem) = runtime.wait(py, async move {
        let builder = Client::builder();
        let builder = if cache {
            builder
        } else {
            builder.without_cache()
        };
        // Published data needs no account, so a sign-in that cannot be used only gets a warning.
        let (client, problem) = Auth::from_env()?.sign_in(&builder.build()?, None).await?;
        let dataset = client.resolve(&name).await?;
        Ok((dataset, problem.map(|problem| problem.to_string())))
    })?;
    if let Some(problem) = problem {
        let message = std::ffi::CString::new(format!("going on without your account: {problem}"))?;
        let kind = py.get_type::<pyo3::exceptions::PyRuntimeWarning>();
        PyErr::warn(py, &kind, &message, 2)?;
    }
    Ok(PyDataset {
        dataset,
        options: ReadOptions {
            unverified: !verify,
        },
        runtime,
    })
}

#[pymethods]
impl PyDataset {
    #[getter]
    fn name(&self) -> String {
        match self.dataset.handle() {
            Some(handle) => format!("{handle}/{}", self.dataset.slug()),
            None => format!("{}/{}", self.dataset.owner(), self.dataset.slug()),
        }
    }

    #[getter]
    fn pinned(&self) -> String {
        self.dataset.pinned().to_string()
    }

    #[getter]
    fn title(&self) -> Option<&str> {
        self.dataset.record().title.as_deref()
    }

    #[getter]
    fn description(&self) -> Option<&str> {
        self.dataset.record().description.as_deref()
    }

    #[getter]
    fn license(&self) -> Option<&str> {
        self.dataset.record().license.as_deref()
    }

    #[getter]
    fn tags(&self) -> Vec<String> {
        self.dataset.record().tags.clone()
    }

    #[getter]
    fn readme(&self) -> Option<&str> {
        self.dataset.record().readme.as_deref()
    }

    #[getter]
    fn version(&self) -> u64 {
        self.dataset.version().version
    }

    #[getter]
    fn private(&self) -> bool {
        self.dataset.is_private()
    }

    /// `(path, size, sha256, format, rows, schema)` of every file.
    fn files(&self) -> Vec<PyFile> {
        let files = self.dataset.files().iter();
        files
            .map(|file| {
                let schema = file.schema.as_ref().map(|columns| {
                    let columns = columns.iter();
                    columns
                        .map(|c| (c.name.clone(), c.column_type.clone()))
                        .collect()
                });
                (
                    file.path.clone(),
                    file.size,
                    file.sha256.to_string(),
                    file.format.as_ref().map(ToString::to_string),
                    file.rows,
                    schema,
                )
            })
            .collect()
    }

    /// `(location, what, kind, message)` of every failure at a location so far.
    fn problems(&self) -> Vec<(String, String, String, String)> {
        let problems = self.dataset.problems().into_iter();
        problems
            .map(|p| {
                let kind = format!("{:?}", p.kind).to_lowercase();
                (p.location, p.what, kind, p.message)
            })
            .collect()
    }

    /// The paths of the files that can be read as tables.
    fn tables(&self) -> Vec<String> {
        let tables = self.dataset.tables();
        let paths = tables.iter().map(|file| file.entry().path.clone());
        paths.collect()
    }

    /// Read files, one after the other, as one stream of record batches.
    fn scan(
        &self,
        py: Python<'_>,
        paths: Vec<String>,
        columns: Option<Vec<String>>,
        limit: Option<usize>,
    ) -> PyResult<Reader> {
        let files = paths
            .iter()
            .map(|path| self.dataset.open_with(path, self.options))
            .collect::<igloo_core::Result<Vec<_>>>()
            .map_err(raise)?;
        let options = ScanOptions {
            columns,
            limit,
            ..Default::default()
        };
        let scan = self.runtime.wait(py, scan_files(files, options))?;
        Ok(Reader::new(scan, self.runtime))
    }

    fn open(&self, path: &str) -> PyResult<PyDatasetFile> {
        let file = self.dataset.open_with(path, self.options).map_err(raise)?;
        Ok(PyDatasetFile {
            file,
            runtime: self.runtime,
        })
    }

    /// Download all files, or some, below `dir`.
    fn download(
        &self,
        py: Python<'_>,
        dir: std::path::PathBuf,
        paths: Option<Vec<String>>,
    ) -> PyResult<Vec<std::path::PathBuf>> {
        let Some(paths) = paths else {
            return self.runtime.wait(py, self.dataset.fetch_all(dir));
        };
        let files = paths
            .iter()
            .map(|path| self.dataset.open(path))
            .collect::<igloo_core::Result<Vec<_>>>()
            .map_err(raise)?;
        self.runtime.wait(py, async move {
            let mut written = Vec::new();
            for file in files {
                let target = dir.join(&file.entry().path);
                file.download_to(&target).await?;
                written.push(target);
            }
            Ok(written)
        })
    }
}

/// One file, for reading parts of it.
#[pyclass(name = "DatasetFile", module = "igloo._igloo", frozen)]
struct PyDatasetFile {
    file: igloo_core::DatasetFile,
    runtime: Runtime,
}

#[pymethods]
impl PyDatasetFile {
    #[getter]
    fn size(&self) -> u64 {
        self.file.size()
    }

    fn read_range<'py>(
        &self,
        py: Python<'py>,
        start: u64,
        end: u64,
    ) -> PyResult<Bound<'py, PyBytes>> {
        // Asking for all of it means the sha256 is checked too.
        let bytes = if start == 0 && end == self.file.size() {
            self.runtime.wait(py, self.file.read())?
        } else {
            self.runtime.wait(py, self.file.read_range(start..end))?
        };
        Ok(PyBytes::new(py, &bytes))
    }
}

/// `(root, public bytes, public files, private bytes, private files)`.
#[pyfunction]
fn cache_usage(py: Python<'_>) -> PyResult<(std::path::PathBuf, u64, u64, u64, u64)> {
    let cache = Cache::new(Cache::default_dir());
    let usage = py.detach(|| cache.usage()).map_err(raise)?;
    Ok((
        cache.root().to_owned(),
        usage.public_bytes,
        usage.public_files,
        usage.private_bytes,
        usage.private_files,
    ))
}

#[pyfunction]
fn cache_clear(py: Python<'_>, private_only: bool) -> PyResult<()> {
    let cache = Cache::new(Cache::default_dir());
    py.detach(|| match private_only {
        true => cache.clear_private(),
        false => cache.clear_all(),
    })
    .map_err(raise)
}

/// `(sha256, blake3, outboard)` of some bytes. The tests publish with it.
#[pyfunction]
fn hashes<'py>(py: Python<'py>, data: &[u8]) -> PyResult<(String, String, Bound<'py, PyBytes>)> {
    let hashes = hash_reader(data, data.len() as u64)?;
    Ok((
        hashes.sha256.to_string(),
        hashes.blake3.to_string(),
        PyBytes::new(py, &hashes.outboard),
    ))
}

#[pymodule]
fn _igloo(module: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = module.py();
    module.add("__version__", env!("CARGO_PKG_VERSION"))?;
    module.add("IglooError", py.get_type::<errors::IglooError>())?;
    module.add("NotFound", py.get_type::<errors::NotFound>())?;
    module.add(
        "VerificationError",
        py.get_type::<errors::VerificationError>(),
    )?;
    module.add_class::<PyDataset>()?;
    module.add_class::<PyDatasetFile>()?;
    module.add_class::<Reader>()?;
    module.add_class::<Batches>()?;
    module.add_class::<Batch>()?;
    module.add_function(wrap_pyfunction!(open_dataset, module)?)?;
    module.add_function(wrap_pyfunction!(cache_usage, module)?)?;
    module.add_function(wrap_pyfunction!(cache_clear, module)?)?;
    module.add_function(wrap_pyfunction!(hashes, module)?)
}
