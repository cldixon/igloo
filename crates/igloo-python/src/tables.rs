//! Record batches, handed to Python through the Arrow C interface without copying.
//!
//! Anything that reads `__arrow_c_stream__` takes these: pyarrow, Polars, DuckDB, pandas.

use std::sync::{Arc, Mutex, PoisonError};

use arrow_array::{
    Array, RecordBatch, RecordBatchIterator, RecordBatchOptions, RecordBatchReader, StructArray,
    ffi::{FFI_ArrowArray, FFI_ArrowSchema},
    ffi_stream::FFI_ArrowArrayStream,
};
use arrow_schema::{ArrowError, Field, Schema, SchemaRef};
use futures::{FutureExt, StreamExt, TryStreamExt, stream::BoxStream};
use igloo_core::{
    DatasetFile, Error, Format, Result,
    arrow::{Scan, ScanOptions},
};
use pyo3::{prelude::*, types::PyCapsule};

use crate::{errors::IglooError, runtime::Runtime};

type BatchStream = BoxStream<'static, Result<RecordBatch>>;

pub fn is_table(file: &DatasetFile) -> bool {
    matches!(
        file.format(),
        Some(Format::Parquet | Format::Csv | Format::Tsv | Format::Jsonl | Format::Arrow)
    )
}

/// Read files one after the other as one table. They must have the same columns.
pub async fn open(
    files: Vec<DatasetFile>,
    options: ScanOptions,
) -> Result<(SchemaRef, BatchStream)> {
    let paths: Vec<_> = files.iter().map(|file| file.entry().path.clone()).collect();
    let limit = options.limit;
    let scans: Vec<Scan> = futures::stream::iter(files)
        .map(|file| {
            let options = options.clone();
            async move { file.scan(options).await }.boxed()
        })
        .buffered(8)
        .try_collect()
        .await?;
    let schema = common_schema(&paths, &scans)?;
    let batches = futures::stream::iter(scans).flatten();
    let target = schema.clone();
    let batches = batches.map(move |batch| {
        let batch = batch?;
        let rows = RecordBatchOptions::new().with_row_count(Some(batch.num_rows()));
        let columns = batch.columns().to_vec();
        Ok(RecordBatch::try_new_with_options(
            target.clone(),
            columns,
            &rows,
        )?)
    });
    let Some(limit) = limit else {
        return Ok((schema, batches.boxed()));
    };
    let batches = batches.scan(limit, |left, batch: Result<RecordBatch>| {
        let next = (*left > 0).then(|| {
            batch.map(|batch| {
                let rows = batch.num_rows().min(*left);
                *left -= rows;
                batch.slice(0, rows)
            })
        });
        std::future::ready(next)
    });
    Ok((schema, batches.boxed()))
}

fn common_schema(paths: &[String], scans: &[Scan]) -> Result<SchemaRef> {
    let schemas: Vec<_> = scans.iter().map(Scan::schema).collect();
    let [first, rest @ ..] = &schemas[..] else {
        return Err(Error::Unsupported("there is no file to read".into()));
    };
    let mut fields: Vec<Field> = first.fields().iter().map(|f| (**f).clone()).collect();
    for (path, schema) in paths[1..].iter().zip(rest) {
        let same = schema.fields().len() == fields.len()
            && fields
                .iter()
                .zip(schema.fields())
                .all(|(a, b)| a.name() == b.name() && a.data_type() == b.data_type());
        if !same {
            return Err(Error::Unsupported(format!(
                "{path:?} does not have the same columns as {:?}, so they cannot be read as one \
                 table; pick files that belong together with files=[…]",
                paths[0]
            )));
        }
        for (field, other) in fields.iter_mut().zip(schema.fields()) {
            let nullable = field.is_nullable() || other.is_nullable();
            field.set_nullable(nullable);
        }
    }
    let metadata = first.metadata().clone();
    Ok(Arc::new(Schema::new_with_metadata(fields, metadata)))
}

fn arrow_error(error: ArrowError) -> PyErr {
    crate::errors::raise(error.into())
}

fn stream_capsule<'py>(
    py: Python<'py>,
    reader: Box<dyn RecordBatchReader + Send>,
) -> PyResult<Bound<'py, PyCapsule>> {
    let stream = FFI_ArrowArrayStream::new(reader);
    PyCapsule::new_with_value(py, stream, c"arrow_array_stream")
}

fn schema_capsule<'py>(py: Python<'py>, schema: &Schema) -> PyResult<Bound<'py, PyCapsule>> {
    let schema = FFI_ArrowSchema::try_from(schema).map_err(arrow_error)?;
    PyCapsule::new_with_value(py, schema, c"arrow_schema")
}

/// Batches that are still being read. Can be gone through once.
#[pyclass(module = "igloo._igloo", frozen)]
pub struct Reader {
    schema: SchemaRef,
    batches: Mutex<Option<BatchStream>>,
    runtime: Runtime,
}

impl Reader {
    pub fn new(schema: SchemaRef, batches: BatchStream, runtime: Runtime) -> Self {
        Self {
            schema,
            batches: Mutex::new(Some(batches)),
            runtime,
        }
    }

    /// Whoever takes the batches must put them back if there may be more.
    fn take(&self) -> PyResult<BatchStream> {
        let mut batches = self.batches.lock().unwrap_or_else(PoisonError::into_inner);
        batches.take().ok_or_else(|| {
            IglooError::new_err("this reader was already used up, closed, or is in use")
        })
    }
}

#[pymethods]
impl Reader {
    /// The next batch, or None at the end.
    fn next_batch(&self, py: Python<'_>) -> PyResult<Option<Batch>> {
        let mut batches = self.take()?;
        let batch = self.runtime.wait(py, batches.try_next())?;
        *self.batches.lock().unwrap_or_else(PoisonError::into_inner) = Some(batches);
        Ok(batch.map(Batch))
    }

    /// Read the rest into memory.
    fn collect(&self, py: Python<'_>) -> PyResult<Batches> {
        let batches = self.runtime.wait(py, self.take()?.try_collect())?;
        Ok(Batches {
            schema: self.schema.clone(),
            batches,
        })
    }

    fn close(&self) {
        self.batches
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
    }

    #[pyo3(signature = (requested_schema=None))]
    fn __arrow_c_stream__<'py>(
        &self,
        py: Python<'py>,
        requested_schema: Option<Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyCapsule>> {
        // Casting to a requested schema is optional in the protocol.
        drop(requested_schema);
        self.runtime.check()?;
        let mut batches = self.take()?;
        let runtime = self.runtime;
        // The consumer calls this from any thread, and may or may not hold the interpreter, so
        // it must not touch Python: that could deadlock.
        let batches = std::iter::from_fn(move || {
            let batch = runtime.block_on(batches.try_next()).transpose()?;
            Some(batch.map_err(|error| ArrowError::ExternalError(Box::new(error))))
        });
        let reader = RecordBatchIterator::new(batches, self.schema.clone());
        stream_capsule(py, Box::new(reader))
    }

    fn __arrow_c_schema__<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyCapsule>> {
        schema_capsule(py, &self.schema)
    }
}

/// Batches in memory. Can be handed out any number of times.
#[pyclass(module = "igloo._igloo", frozen)]
pub struct Batches {
    schema: SchemaRef,
    batches: Vec<RecordBatch>,
}

#[pymethods]
impl Batches {
    fn __len__(&self) -> usize {
        self.batches.iter().map(RecordBatch::num_rows).sum()
    }

    #[pyo3(signature = (requested_schema=None))]
    fn __arrow_c_stream__<'py>(
        &self,
        py: Python<'py>,
        requested_schema: Option<Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyCapsule>> {
        drop(requested_schema);
        let batches = self.batches.clone().into_iter().map(Ok);
        let reader = RecordBatchIterator::new(batches, self.schema.clone());
        stream_capsule(py, Box::new(reader))
    }

    fn __arrow_c_schema__<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyCapsule>> {
        schema_capsule(py, &self.schema)
    }
}

/// One batch.
#[pyclass(module = "igloo._igloo", frozen)]
pub struct Batch(RecordBatch);

#[pymethods]
impl Batch {
    #[pyo3(signature = (requested_schema=None))]
    fn __arrow_c_array__<'py>(
        &self,
        py: Python<'py>,
        requested_schema: Option<Bound<'py, PyAny>>,
    ) -> PyResult<(Bound<'py, PyCapsule>, Bound<'py, PyCapsule>)> {
        drop(requested_schema);
        let schema = schema_capsule(py, &self.0.schema())?;
        let array = FFI_ArrowArray::new(&StructArray::from(self.0.clone()).to_data());
        let array = PyCapsule::new_with_value(py, array, c"arrow_array")?;
        Ok((schema, array))
    }
}
