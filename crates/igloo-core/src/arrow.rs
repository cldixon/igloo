//! Files as Arrow record batches.
//!
//! Of Parquet, only the footer and the chosen columns are fetched. The other formats are fetched
//! whole, once.

mod infer;

use std::{
    collections::HashSet,
    fmt,
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    ops::Range,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use arrow_array::{RecordBatch, RecordBatchOptions};
use arrow_cast::cast;
use arrow_schema::{ArrowError, DataType, Field, Schema, SchemaRef};
use bytes::Bytes;
use futures::{FutureExt, Stream, StreamExt, TryStreamExt, future::BoxFuture, stream::BoxStream};
use parquet::{
    arrow::{
        ParquetRecordBatchStreamBuilder, ProjectionMask,
        arrow_reader::ArrowReaderOptions,
        async_reader::{AsyncFileReader, MetadataFetch},
    },
    errors::ParquetError,
    file::metadata::{ParquetMetaData, ParquetMetaDataReader},
};

use crate::{
    dataset::{RemoteFile, TAIL},
    error::{Error, Result},
    store::blocking,
};

const BATCH: usize = 8192;

/// What to read of a table.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ScanOptions {
    /// Only these columns, in this order. Default: all.
    pub columns: Option<Vec<String>>,
    /// Stop after this many rows.
    pub limit: Option<usize>,
}

/// A stream of record batches that knows its schema.
pub struct Scan {
    schema: SchemaRef,
    batches: BoxStream<'static, Result<RecordBatch>>,
}

impl Scan {
    /// The schema of every batch.
    pub fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }

    /// Read everything into memory.
    pub async fn collect(self) -> Result<Vec<RecordBatch>> {
        self.batches.try_collect().await
    }

    /// Bring batches to `schema`, and stop after `limit` rows.
    pub(crate) fn shaped(self, schema: SchemaRef, limit: Option<usize>) -> Self {
        let target = schema.clone();
        let batches = self
            .batches
            .map(move |batch| shape(&batch?, &target).map_err(Error::from))
            .boxed();
        let state = (batches, limit.unwrap_or(usize::MAX));
        let batches = futures::stream::try_unfold(state, async |(mut batches, left)| {
            if left == 0 {
                return Ok(None);
            }
            Ok(batches.try_next().await?.map(|batch: RecordBatch| {
                let rows = batch.num_rows().min(left);
                (batch.slice(0, rows), (batches, left - rows))
            }))
        });
        Self {
            schema,
            batches: batches.boxed(),
        }
    }
}

impl fmt::Debug for Scan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Scan({:?})", self.schema)
    }
}

impl Stream for Scan {
    type Item = Result<RecordBatch>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.batches.poll_next_unpin(cx)
    }
}

/// The columns of `schema` out of a batch, by name and as its types.
fn shape(batch: &RecordBatch, schema: &SchemaRef) -> Result<RecordBatch, ArrowError> {
    let columns = schema.fields().iter().map(|field| {
        let column = batch.column(batch.schema_ref().index_of(field.name())?);
        if column.data_type() == field.data_type() {
            Ok(column.clone())
        } else {
            cast(column, field.data_type())
        }
    });
    let columns = columns.collect::<Result<_, _>>()?;
    let rows = RecordBatchOptions::new().with_row_count(Some(batch.num_rows()));
    RecordBatch::try_new_with_options(schema.clone(), columns, &rows)
}

/// The formats that are tables, with the separator of CSV and TSV.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Format {
    Parquet,
    Csv(u8),
    Jsonl,
    Arrow,
}

impl RemoteFile {
    pub(crate) fn format(&self) -> Option<Format> {
        let lower = self.path().to_ascii_lowercase();
        if [".zst", ".bz2", ".xz"]
            .iter()
            .any(|end| lower.ends_with(end))
        {
            return None;
        }
        // The instance looks through this: `sites.csv.gz` is csv to it.
        let gzip = lower.ends_with(".gz");
        match self.entry().format.as_deref()? {
            "csv" => Some(Format::Csv(b',')),
            "tsv" => Some(Format::Csv(b'\t')),
            "jsonl" => Some(Format::Jsonl),
            "parquet" if !gzip => Some(Format::Parquet),
            "arrow" if !gzip => Some(Format::Arrow),
            _ => None,
        }
    }

    /// Whether [`scan`](Self::scan) can read it: Parquet, CSV, TSV, JSON Lines or an Arrow file.
    pub fn is_table(&self) -> bool {
        self.format().is_some()
    }

    fn known_format(&self) -> Result<Format> {
        self.format().ok_or_else(|| {
            Error::Unsupported(format!(
                "{} cannot be read as a table; Parquet, CSV, TSV, JSON Lines and Arrow files can",
                self.path()
            ))
        })
    }

    /// The columns of the file.
    pub async fn schema(&self) -> Result<SchemaRef> {
        let format = self.known_format()?;
        if format == Format::Parquet {
            let reader = ParquetFile(self.clone());
            let builder = ParquetRecordBatchStreamBuilder::new(reader).await?;
            return Ok(builder.schema().clone());
        }
        let schema = self.0.schema.get_or_try_init(async || {
            let copy = self.local().await?;
            blocking(move || copy.schema(format)).await
        });
        schema.await.cloned()
    }

    /// Read the file as record batches.
    pub async fn scan(&self, options: ScanOptions) -> Result<Scan> {
        let format = self.known_format()?;
        let ScanOptions { columns, limit } = options;
        if format != Format::Parquet {
            let all = self.schema().await?;
            let schema = select(&all, columns.as_deref())?;
            // To count rows, something has to be read of them.
            let read = if schema.fields().is_empty() && !all.fields().is_empty() {
                Arc::new(all.project(&[0])?)
            } else {
                schema.clone()
            };
            let (copy, wanted) = (self.local().await?, read.clone());
            let batches = blocking(move || copy.batches(format, all, wanted)).await?;
            return Ok(on_a_thread(batches, read).shaped(schema, limit));
        }
        let mut builder = ParquetRecordBatchStreamBuilder::new(ParquetFile(self.clone())).await?;
        let schema = select(builder.schema(), columns.as_deref())?;
        if columns.is_some() {
            let indices = schema.fields().iter().map(|f| {
                let found = builder.schema().index_of(f.name());
                found.expect("selected from this schema")
            });
            let mask = ProjectionMask::roots(builder.parquet_schema(), indices);
            builder = builder.with_projection(mask);
        }
        if let Some(limit) = limit {
            builder = builder.with_limit(limit);
        }
        let batches = builder.with_batch_size(BATCH).build()?;
        let scan = Scan {
            schema: schema.clone(),
            batches: batches.map_err(Error::from).boxed(),
        };
        Ok(scan.shaped(schema, limit))
    }

    async fn local(&self) -> Result<Copy> {
        Ok(Copy {
            file: self.copy().await?,
            gzip: self.path().to_ascii_lowercase().ends_with(".gz"),
        })
    }
}

/// The chosen columns, in the order they were asked for.
fn select(schema: &SchemaRef, columns: Option<&[String]>) -> Result<SchemaRef> {
    let Some(columns) = columns else {
        return Ok(schema.clone());
    };
    let mut seen = HashSet::new();
    let mut indices = Vec::new();
    for name in columns.iter().filter(|name| seen.insert(*name)) {
        indices.push(schema.index_of(name).map_err(|_| {
            let names: Vec<_> = schema.fields().iter().map(|f| f.name().as_str()).collect();
            Error::Unsupported(format!(
                "there is no column {name:?}; there are {}",
                names.join(", ")
            ))
        })?);
    }
    Ok(Arc::new(schema.project(&indices)?))
}

type Batches = Box<dyn Iterator<Item = Result<RecordBatch, ArrowError>> + Send>;

/// A file that is on this computer.
struct Copy {
    file: Arc<File>,
    gzip: bool,
}

impl Copy {
    fn reader(&self) -> BufReader<Box<dyn Read + Send>> {
        let cursor = Cursor(self.file.clone(), 0);
        let reader: Box<dyn Read + Send> = if self.gzip {
            Box::new(flate2::bufread::MultiGzDecoder::new(BufReader::new(cursor)))
        } else {
            Box::new(cursor)
        };
        BufReader::with_capacity(256 * 1024, reader)
    }

    fn schema(&self, format: Format) -> Result<SchemaRef> {
        match format {
            Format::Csv(delimiter) => infer::csv_schema(self.reader(), delimiter),
            Format::Jsonl => {
                let (schema, _) = arrow_json::reader::infer_json_schema(self.reader(), None)?;
                Ok(Arc::new(schema))
            }
            Format::Arrow | Format::Parquet => Ok(self.arrow(None)?.schema()),
        }
    }

    fn arrow(
        &self,
        columns: Option<Vec<usize>>,
    ) -> Result<arrow_ipc::reader::FileReader<BufReader<Cursor>>> {
        let reader = BufReader::new(Cursor(self.file.clone(), 0));
        Ok(arrow_ipc::reader::FileReader::try_new(reader, columns)?)
    }

    /// The columns of `wanted`, out of those the file has, in the file's order.
    fn batches(&self, format: Format, all: SchemaRef, wanted: SchemaRef) -> Result<Batches> {
        let indices = wanted.fields().iter().map(|f| all.index_of(f.name()));
        let mut indices: Vec<usize> = indices.collect::<Result<_, _>>()?;
        indices.sort_unstable();
        Ok(match format {
            Format::Csv(delimiter) => {
                let csv = arrow_csv::ReaderBuilder::new(all)
                    .with_header(true)
                    .with_delimiter(delimiter)
                    .with_batch_size(BATCH)
                    .with_projection(indices);
                Box::new(csv.build_buffered(self.reader())?)
            }
            Format::Jsonl => {
                // Keys that are not in the schema are skipped.
                let json = arrow_json::ReaderBuilder::new(wanted).with_batch_size(BATCH);
                Box::new(json.build(self.reader())?)
            }
            Format::Arrow | Format::Parquet => Box::new(self.arrow(Some(indices))?),
        })
    }
}

/// An independent place in a file that other readers share.
struct Cursor(Arc<File>, u64);

impl Read for Cursor {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        #[cfg(unix)]
        let read = std::os::unix::fs::FileExt::read_at(&*self.0, buffer, self.1)?;
        #[cfg(windows)]
        let read = std::os::windows::fs::FileExt::seek_read(&*self.0, buffer, self.1)?;
        self.1 += read as u64;
        Ok(read)
    }
}

impl Seek for Cursor {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let at = match to {
            SeekFrom::Start(at) => Some(at),
            SeekFrom::End(by) => self.0.metadata()?.len().checked_add_signed(by),
            SeekFrom::Current(by) => self.1.checked_add_signed(by),
        };
        self.1 = at.ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.1)
    }
}

/// Run a blocking reader on its own thread, handing over batches as they are asked for.
fn on_a_thread(batches: Batches, schema: SchemaRef) -> Scan {
    let (send, receive) = tokio::sync::mpsc::channel(2);
    tokio::task::spawn_blocking(move || {
        for batch in batches {
            let failed = batch.is_err();
            // The receiver is gone when the caller stopped reading.
            if send.blocking_send(batch.map_err(Error::from)).is_err() || failed {
                break;
            }
        }
    });
    let batches = futures::stream::unfold(receive, async |mut receive| {
        receive.recv().await.map(|batch| (batch, receive))
    });
    Scan {
        schema,
        batches: batches.boxed(),
    }
}

/// Read files one after the other as one table. They must have the same columns.
pub async fn scan_files(files: Vec<RemoteFile>, options: ScanOptions) -> Result<Scan> {
    let ScanOptions { columns, limit } = options;
    let schema = common_schema(&files).await?;
    let schema = select(&schema, columns.as_deref())?;
    let names: Vec<_> = schema.fields().iter().map(|f| f.name().clone()).collect();
    let target = schema.clone();
    let batches = futures::stream::iter(files).then(move |file| {
        let options = ScanOptions {
            columns: Some(names.clone()),
            limit,
        };
        let target = target.clone();
        async move { Ok::<_, Error>(file.scan(options).await?.shaped(target, None)) }
    });
    let all = Scan {
        schema: schema.clone(),
        batches: batches.try_flatten().boxed(),
    };
    Ok(all.shaped(schema, limit))
}

/// The schema of files read as one table: the same column names in any order, and types that go
/// together. Otherwise [`Error::DifferentColumns`].
pub async fn common_schema(files: &[RemoteFile]) -> Result<SchemaRef> {
    let schemas = files.iter().map(|file| {
        let file = file.clone();
        async move { file.schema().await }.boxed()
    });
    let schemas: Vec<SchemaRef> = futures::stream::iter(schemas.collect::<Vec<_>>())
        .buffered(8)
        .try_collect()
        .await?;
    let [first, rest @ ..] = &*schemas else {
        return Err(Error::Unsupported("there is no table to read".into()));
    };
    // Metadata says nothing about the data, and differs between files that are otherwise alike.
    let plain = |f: &Field| Field::new(f.name(), f.data_type().clone(), true);
    let mut fields: Vec<Field> = first.fields().iter().map(|f| plain(f)).collect();
    for (file, schema) in files.iter().skip(1).zip(rest) {
        let different = || Error::DifferentColumns {
            first: files[0].path().into(),
            path: file.path().into(),
        };
        if schema.fields().len() != fields.len() {
            return Err(different());
        }
        for field in &mut fields {
            let other = schema.field_with_name(field.name());
            let other = other.map_err(|_| different())?.data_type();
            let kind = common_type(field.data_type(), other).ok_or_else(different)?;
            field.set_data_type(kind);
        }
    }
    Ok(Arc::new(Schema::new(fields)))
}

/// A type that both can be turned into without losing anything.
fn common_type(a: &DataType, b: &DataType) -> Option<DataType> {
    use DataType::*;
    let text = |t: &DataType| matches!(t, Utf8 | LargeUtf8 | Utf8View);
    let measured = |t: &DataType| matches!(t, Boolean | Date32 | Int64 | Float64 | Timestamp(..));
    match (a, b) {
        (a, b) if a == b => Some(a.clone()),
        // A column with nothing in it yet.
        (Null, t) | (t, Null) => Some(t.clone()),
        (a, b) if text(a) && text(b) => Some(Utf8),
        (a, b) if a.is_integer() && b.is_integer() => {
            let big = |t: &DataType| matches!(t, UInt64);
            (!big(a) && !big(b)).then_some(Int64)
        }
        (a, b) if a.is_numeric() && b.is_numeric() && !a.is_decimal() && !b.is_decimal() => {
            Some(Float64)
        }
        // Types that were only measured from text can go back to it.
        (a, b) if (text(a) && measured(b)) || (measured(a) && text(b)) => Some(Utf8),
        _ => None,
    }
}

/// Lets the `parquet` crate read a [`RemoteFile`].
struct ParquetFile(RemoteFile);

fn external(error: Error) -> ParquetError {
    ParquetError::External(Box::new(error))
}

impl AsyncFileReader for ParquetFile {
    fn get_bytes(&mut self, range: Range<u64>) -> BoxFuture<'_, parquet::errors::Result<Bytes>> {
        async move { self.0.read_part(range).await.map_err(external) }.boxed()
    }

    fn get_byte_ranges(
        &mut self,
        ranges: Vec<Range<u64>>,
    ) -> BoxFuture<'_, parquet::errors::Result<Vec<Bytes>>> {
        async move { self.0.read_parts(&ranges).await.map_err(external) }.boxed()
    }

    fn get_metadata<'a>(
        &'a mut self,
        _: Option<&'a ArrowReaderOptions>,
    ) -> BoxFuture<'a, parquet::errors::Result<Arc<ParquetMetaData>>> {
        async move {
            let reader = ParquetMetaDataReader::new().with_prefetch_hint(Some(TAIL));
            let size = self.0.size();
            Ok(Arc::new(reader.load_and_finish(Fetch(self), size).await?))
        }
        .boxed()
    }
}

struct Fetch<'a>(&'a mut ParquetFile);

impl MetadataFetch for Fetch<'_> {
    fn fetch(&mut self, range: Range<u64>) -> BoxFuture<'_, parquet::errors::Result<Bytes>> {
        self.0.get_bytes(range)
    }
}
