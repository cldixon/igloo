//! `igloo._igloo`: the native half of the Python package. `python/igloo/` wraps it.
//!
//! Every call that waits lets other Python threads run, and stops on Ctrl-C.

mod errors;
mod runtime;
mod tables;

use std::path::PathBuf;

use igloo_core::{
    Address, Client, Dataset, Error, Place, RemoteFile, Token,
    arrow::{ScanOptions, scan_files},
    sql,
};
use pyo3::{prelude::*, types::PyBytes};

use errors::raise;
use runtime::Runtime;
use tables::{Batch, Batches, Reader};

/// A client for one call, so that it follows the environment and whoever is signed in by now. A
/// token is for `instance`, or else for the default one.
async fn client(token: Option<String>, instance: Option<&Address>) -> igloo_core::Result<Client> {
    let client = Client::from_env()?;
    let Some(token) = token else {
        return Ok(client);
    };
    let instance = match instance {
        Some(instance) => instance.clone(),
        None => client.default_address().await?.ok_or_else(|| {
            Error::SignIn(
                "say which instance the token is for: give its address, or set IGLOO_INSTANCE"
                    .into(),
            )
        })?,
    };
    Ok(client.with_token(instance, Token::new(token)?))
}

/// A dataset as it was when it was opened.
#[pyclass(name = "Dataset", module = "igloo._igloo", frozen)]
struct PyDataset {
    dataset: Dataset,
    /// The file or folder that was named after the dataset.
    #[pyo3(get)]
    path: String,
    runtime: Runtime,
}

#[pyfunction]
fn open_dataset(py: Python<'_>, name: String, token: Option<String>) -> PyResult<PyDataset> {
    let runtime = Runtime::current()?;
    let (dataset, path) = runtime.wait(py, async move {
        let place = name.parse::<Place>()?;
        let client = client(token, place.instance.as_ref()).await?;
        let dataset = client.handle(&place).await?.open().await?;
        Ok((dataset, place.path))
    })?;
    Ok(PyDataset {
        dataset,
        path,
        runtime,
    })
}

/// A dataset in a list: name, title, description, whether it is public, files and bytes.
type Listed = (
    String,
    Option<String>,
    Option<String>,
    bool,
    Option<u64>,
    Option<u64>,
);

#[pyfunction]
fn list_datasets(
    py: Python<'_>,
    instance: Option<String>,
    token: Option<String>,
) -> PyResult<Vec<Listed>> {
    Runtime::current()?.wait(py, async move {
        let address = instance.map(|address| address.parse()).transpose()?;
        let client = client(token, address.as_ref()).await?;
        let instance = client.instance(address.as_ref()).await?;
        let found = instance.datasets(None).await?.into_iter();
        let found = found.map(|dataset| {
            let stats = dataset.stats;
            (
                format!("{}/{}", instance.address(), dataset.slug),
                dataset.title,
                dataset.description,
                dataset.public,
                stats.as_ref().map(|stats| stats.files),
                stats.as_ref().map(|stats| stats.bytes),
            )
        });
        Ok(found.collect())
    })
}

#[pyfunction]
fn query(
    py: Python<'_>,
    sql: String,
    instance: Option<String>,
    token: Option<String>,
) -> PyResult<Batches> {
    let answer = Runtime::current()?.wait(py, async move {
        let address = instance
            .map(|address| address.parse::<Address>())
            .transpose()?;
        let mut client = client(token, address.as_ref()).await?;
        if let Some(address) = address {
            client = client.default_instance(address);
        }
        sql::query(&client, &sql, None, None).await
    })?;
    Ok(Batches::new(answer.schema, answer.batches))
}

type PyFile = (String, u64, Option<String>, Option<String>, String);

#[pymethods]
impl PyDataset {
    #[getter]
    fn name(&self) -> String {
        self.dataset.name()
    }

    #[getter]
    fn title(&self) -> Option<&str> {
        self.dataset.detail().dataset.title.as_deref()
    }

    #[getter]
    fn description(&self) -> Option<&str> {
        self.dataset.detail().dataset.description.as_deref()
    }

    #[getter]
    fn license(&self) -> Option<&str> {
        self.dataset.detail().dataset.license.as_deref()
    }

    #[getter]
    fn tags(&self) -> Vec<String> {
        self.dataset.detail().dataset.tags.clone()
    }

    #[getter]
    fn public(&self) -> bool {
        self.dataset.detail().dataset.public
    }

    #[getter]
    fn readme(&self) -> Option<&str> {
        self.dataset.detail().readme.as_deref()
    }

    /// `(path, size, format, last modified, url)` of every file.
    fn files(&self) -> Vec<PyFile> {
        let files = self.dataset.files().iter();
        files
            .map(|file| {
                let entry = file.entry();
                (
                    entry.path.clone(),
                    entry.size,
                    entry.format.clone(),
                    entry.last_modified.clone(),
                    file.url().into(),
                )
            })
            .collect()
    }

    /// Read files, one after the other, as one stream of record batches.
    fn scan(
        &self,
        py: Python<'_>,
        patterns: Option<Vec<String>>,
        columns: Option<Vec<String>>,
        limit: Option<usize>,
    ) -> PyResult<Reader> {
        let files = match patterns {
            None => self.dataset.tables(),
            Some(patterns) => {
                let chosen = self.dataset.select(&patterns).map_err(raise)?;
                // A pattern means the tables it matches. A path means that file.
                let wanted = |file: &RemoteFile| {
                    file.is_table() || patterns.iter().any(|p| p == file.path())
                };
                chosen.into_iter().filter(wanted).collect()
            }
        };
        let options = ScanOptions { columns, limit };
        let scan = self.runtime.wait(py, scan_files(files, options))?;
        Ok(Reader::new(scan, self.runtime))
    }

    fn open(&self, path: &str) -> PyResult<PyDatasetFile> {
        Ok(PyDatasetFile {
            file: self.dataset.file(path).map_err(raise)?,
            runtime: self.runtime,
        })
    }

    /// Download all files, or some, below `dir`.
    fn download(
        &self,
        py: Python<'_>,
        dir: PathBuf,
        patterns: Option<Vec<String>>,
    ) -> PyResult<Vec<PathBuf>> {
        self.runtime.wait(py, async {
            let files = match patterns {
                None => self.dataset.files().to_vec(),
                Some(patterns) => self.dataset.select(&patterns)?,
            };
            let done = RemoteFile::download(&files, &dir, &()).await?;
            let paths = done.into_iter().map(|file| {
                let outcome = file.outcome?;
                Ok(outcome.path().to_owned())
            });
            paths.collect()
        })
    }
}

/// One file, for reading parts of it.
#[pyclass(name = "DatasetFile", module = "igloo._igloo", frozen)]
struct PyDatasetFile {
    file: RemoteFile,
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
        let bytes = self.runtime.wait(py, self.file.read_range(start..end))?;
        Ok(PyBytes::new(py, &bytes))
    }
}

#[pymodule]
fn _igloo(module: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = module.py();
    module.add("__version__", env!("CARGO_PKG_VERSION"))?;
    module.add("IglooError", py.get_type::<errors::IglooError>())?;
    module.add("NotFound", py.get_type::<errors::NotFound>())?;
    module.add_class::<PyDataset>()?;
    module.add_class::<PyDatasetFile>()?;
    module.add_class::<Reader>()?;
    module.add_class::<Batches>()?;
    module.add_class::<Batch>()?;
    module.add_function(wrap_pyfunction!(open_dataset, module)?)?;
    module.add_function(wrap_pyfunction!(list_datasets, module)?)?;
    module.add_function(wrap_pyfunction!(query, module)?)
}
