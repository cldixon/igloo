//! Record batches, handed to Python through the Arrow C interface without copying.
//!
//! Anything that reads `__arrow_c_stream__` takes these: pyarrow, Polars, DuckDB, pandas.

use std::sync::{Mutex, PoisonError};

use arrow_array::{
    Array, RecordBatch, RecordBatchIterator, RecordBatchReader, StructArray,
    ffi::{FFI_ArrowArray, FFI_ArrowSchema},
    ffi_stream::FFI_ArrowArrayStream,
};
use arrow_schema::{ArrowError, Schema, SchemaRef};
use futures::TryStreamExt;
use igloo_core::arrow::Scan;
use pyo3::{prelude::*, types::PyCapsule};

use crate::{errors::IglooError, runtime::Runtime};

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
    batches: Mutex<Option<Scan>>,
    runtime: Runtime,
}

impl Reader {
    pub fn new(batches: Scan, runtime: Runtime) -> Self {
        Self {
            schema: batches.schema(),
            batches: Mutex::new(Some(batches)),
            runtime,
        }
    }

    /// Whoever takes the batches must put them back if there may be more.
    fn take(&self) -> PyResult<Scan> {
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
        let batches = self.runtime.wait(py, self.take()?.collect())?;
        Ok(Batches::new(self.schema.clone(), batches))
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

impl Batches {
    pub fn new(schema: SchemaRef, batches: Vec<RecordBatch>) -> Self {
        Self { schema, batches }
    }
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
