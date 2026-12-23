//! Arrow record batches from dataset files, and an [`ObjectStore`] over a dataset.
//!
//! Parquet is read with verified range requests: only the footer and the chosen columns are
//! fetched. The other formats are fetched whole.

use std::{
    collections::{BTreeSet, HashMap},
    fmt,
    fs::File,
    io::BufReader,
    ops::Range,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use arrow_array::{RecordBatch, RecordBatchOptions};
use arrow_schema::{ArrowError, DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use bytes::Bytes;
use chrono::Utc;
use futures::{FutureExt, Stream, StreamExt, TryStreamExt, future::BoxFuture, stream::BoxStream};
use object_store::{
    Attributes, CopyOptions, Extensions, GetOptions, GetResult, GetResultPayload, ListResult,
    MultipartUpload, ObjectMeta, ObjectStore, PutMultipartOptions, PutOptions, PutPayload,
    PutResult, path::Path as StorePath,
};
use parquet::{
    arrow::{
        ParquetRecordBatchStreamBuilder, ProjectionMask,
        arrow_reader::ArrowReaderOptions,
        async_reader::{AsyncFileReader, MetadataFetch},
    },
    errors::ParquetError,
    file::metadata::{PageIndexPolicy, ParquetMetaData, ParquetMetaDataReader},
};

use crate::error::{Error, Result};
use crate::hash::blocking;
use crate::manifest::{Column, Format};
use crate::read::{Dataset, DatasetFile, segments};

/// Bytes read from the end of a Parquet file to find its footer. One verified group.
const FOOTER_HINT: usize = 64 * 1024;

/// What to read of a table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanOptions {
    /// Only these columns, by name. They come in the file's order. Default: all.
    pub columns: Option<Vec<String>>,
    /// Stop after this many rows.
    pub limit: Option<usize>,
    /// The most rows per batch.
    pub batch_size: usize,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            columns: None,
            limit: None,
            batch_size: 8192,
        }
    }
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

    fn new(
        schema: SchemaRef,
        batches: impl Stream<Item = Result<RecordBatch>> + Send + 'static,
        limit: Option<usize>,
    ) -> Self {
        let Some(limit) = limit else {
            return Self {
                schema,
                batches: batches.boxed(),
            };
        };
        let batches = batches.boxed();
        let limited = futures::stream::try_unfold((batches, limit), async |(mut batches, left)| {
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
            batches: limited.boxed(),
        }
    }
}

impl fmt::Debug for Scan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Scan")
            .field("schema", &self.schema)
            .finish_non_exhaustive()
    }
}

impl Stream for Scan {
    type Item = Result<RecordBatch>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.batches.poll_next_unpin(cx)
    }
}

impl Dataset {
    /// Read one file as record batches: Parquet, CSV, TSV, JSON Lines or an Arrow file.
    pub async fn scan(&self, path: &str, options: ScanOptions) -> Result<Scan> {
        self.open(path)?.scan(options).await
    }

    /// Read one whole file into memory as record batches.
    pub async fn to_arrow(&self, path: &str) -> Result<Vec<RecordBatch>> {
        self.scan(path, ScanOptions::default())
            .await?
            .collect()
            .await
    }

    /// The files that can be read as tables, in the manifest's order.
    pub fn tables(&self) -> Vec<DatasetFile> {
        let files = self.files().iter();
        files
            .filter_map(|file| self.open(&file.path).ok())
            .filter(DatasetFile::is_table)
            .collect()
    }

    /// This version's files as a read-only object store, for engines that take one. Objects are
    /// named by their path in the dataset, and every read is verified.
    pub fn object_store(&self) -> DatasetStore {
        let paths = self
            .files()
            .iter()
            .map(|file| StorePath::from(file.path.as_str()));
        DatasetStore {
            index: paths.zip(0..).collect(),
            dataset: self.clone(),
        }
    }
}

impl DatasetFile {
    /// The file's format, from the manifest or else its extension.
    pub fn format(&self) -> Option<Format> {
        self.entry()
            .format
            .or_else(|| Format::from_path(&self.entry().path))
    }

    /// Whether [`scan`](Self::scan) can read a file of this format.
    pub fn is_table(&self) -> bool {
        matches!(
            self.format(),
            Some(Format::Parquet | Format::Csv | Format::Tsv | Format::Jsonl | Format::Arrow)
        )
    }

    /// Read the file as record batches.
    pub async fn scan(&self, options: ScanOptions) -> Result<Scan> {
        match self.format() {
            Some(Format::Parquet) => self.scan_parquet(options).await,
            Some(Format::Csv) => self.scan_csv(b',', options).await,
            Some(Format::Tsv) => self.scan_csv(b'\t', options).await,
            Some(Format::Jsonl) => self.scan_jsonl(options).await,
            Some(Format::Arrow) => self.scan_ipc(options).await,
            Some(_) | None => Err(Error::Unsupported(format!(
                "{} cannot be read as a table: only parquet, csv, tsv, jsonl and arrow can",
                self.entry().path
            ))),
        }
    }

    async fn scan_parquet(&self, options: ScanOptions) -> Result<Scan> {
        let mut builder = ParquetRecordBatchStreamBuilder::new(ParquetFile(self.clone())).await?;
        if let Some(columns) = select(builder.schema(), &options)? {
            let mask = ProjectionMask::roots(builder.parquet_schema(), columns);
            builder = builder.with_projection(mask);
        }
        if let Some(limit) = options.limit {
            builder = builder.with_limit(limit);
        }
        let stream = builder.with_batch_size(options.batch_size.max(1)).build()?;
        Ok(Scan::new(
            stream.schema().clone(),
            stream.map_err(Error::from),
            None,
        ))
    }

    async fn scan_csv(&self, delimiter: u8, options: ScanOptions) -> Result<Scan> {
        let file = self.whole().await?;
        let columns = self.entry().schema.clone().unwrap_or_default();
        blocking_scan(options, move |options| {
            let format = arrow_csv::reader::Format::default()
                .with_header(true)
                .with_delimiter(delimiter);
            let (inferred, _) = format.infer_schema(reader(&file), None)?;
            let schema = Arc::new(with_measured_types(inferred, &columns));
            let mut builder = arrow_csv::ReaderBuilder::new(schema.clone())
                .with_format(format)
                .with_batch_size(options.batch_size.max(1));
            if let Some(columns) = select(&schema, options)? {
                builder = builder.with_projection(columns);
            }
            let batches = builder.build_buffered(reader(&file))?;
            Ok((batches.schema(), Box::new(batches) as _))
        })
        .await
    }

    async fn scan_jsonl(&self, options: ScanOptions) -> Result<Scan> {
        let file = self.whole().await?;
        blocking_scan(options, move |options| {
            let (mut schema, _) = arrow_json::reader::infer_json_schema(reader(&file), None)?;
            if let Some(columns) = select(&schema, options)? {
                // Keys that are not in the schema are skipped.
                schema = schema.project(&columns)?;
            }
            let schema = Arc::new(schema);
            let batches = arrow_json::ReaderBuilder::new(schema.clone())
                .with_batch_size(options.batch_size.max(1))
                .build(reader(&file))?;
            Ok((schema, Box::new(batches) as _))
        })
        .await
    }

    async fn scan_ipc(&self, options: ScanOptions) -> Result<Scan> {
        let file = self.whole().await?;
        blocking_scan(options, move |options| {
            let open = |columns| arrow_ipc::reader::FileReader::try_new(reader(&file), columns);
            let mut batches = open(None)?;
            if let Some(columns) = select(&batches.schema(), options)? {
                batches = open(Some(columns))?;
            }
            Ok((batches.schema(), Box::new(batches) as _))
        })
        .await
    }
}

/// Read files one after the other as one table. They must have the same columns.
pub async fn scan_files(files: Vec<DatasetFile>, options: ScanOptions) -> Result<Scan> {
    let limit = options.limit;
    let scans = files.iter().map(|file| {
        let (file, options) = (file.clone(), options.clone());
        async move { file.scan(options).await }.boxed()
    });
    let scans: Vec<Scan> = futures::stream::iter(scans.collect::<Vec<_>>())
        .buffered(8)
        .try_collect()
        .await?;
    let schemas: Vec<_> = scans.iter().map(Scan::schema).collect();
    let schema = common_schema(&files, &schemas)?;
    let target = schema.clone();
    let batches = futures::stream::iter(scans).flatten().map(move |batch| {
        let batch = batch?;
        let rows = RecordBatchOptions::new().with_row_count(Some(batch.num_rows()));
        let columns = batch.columns().to_vec();
        Ok(RecordBatch::try_new_with_options(
            target.clone(),
            columns,
            &rows,
        )?)
    });
    Ok(Scan::new(schema, batches, limit))
}

/// The schema of files read as one table, or [`Error::DifferentColumns`]. `schemas` are those of
/// `files`, in the same order. A column may hold nulls if it may in any of the files; metadata
/// that says nothing about the data is the first file's.
pub fn common_schema(files: &[DatasetFile], schemas: &[SchemaRef]) -> Result<SchemaRef> {
    let [first, rest @ ..] = schemas else {
        return Err(Error::Unsupported("there is no file to read".into()));
    };
    let mut fields: Vec<Field> = first.fields().iter().map(|f| (**f).clone()).collect();
    for (file, schema) in files.iter().skip(1).zip(rest) {
        let same = schema.fields().len() == fields.len()
            && fields
                .iter()
                .zip(schema.fields())
                .all(|(a, b)| a.name() == b.name() && a.data_type() == b.data_type());
        if !same {
            return Err(Error::DifferentColumns {
                first: files[0].entry().path.clone(),
                path: file.entry().path.clone(),
            });
        }
        for (field, other) in fields.iter_mut().zip(schema.fields()) {
            field.set_nullable(field.is_nullable() || other.is_nullable());
        }
    }
    let metadata = first.metadata().clone();
    Ok(Arc::new(Schema::new_with_metadata(fields, metadata)))
}

/// An independent cursor over a file that other readers share.
fn reader(file: &Arc<File>) -> BufReader<positioned_io::SizeCursor<Shared>> {
    BufReader::with_capacity(
        256 * 1024,
        positioned_io::SizeCursor::new(Shared(file.clone())),
    )
}

struct Shared(Arc<File>);

impl positioned_io::ReadAt for Shared {
    fn read_at(&self, position: u64, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.0.read_at(position, buffer)
    }
}

impl positioned_io::Size for Shared {
    fn size(&self) -> std::io::Result<Option<u64>> {
        Ok(Some(self.0.metadata()?.len()))
    }
}

/// Indices of the chosen columns in the file's order. `None` for all.
fn select(schema: &Schema, options: &ScanOptions) -> Result<Option<Vec<usize>>> {
    let Some(columns) = &options.columns else {
        return Ok(None);
    };
    let indices: Result<BTreeSet<_>, ArrowError> =
        columns.iter().map(|name| schema.index_of(name)).collect();
    Ok(Some(indices?.into_iter().collect()))
}

/// Where the manifest measured a type, trust it over a guess from the text. This is what keeps a
/// VARCHAR column of ZIP codes from losing its leading zeros.
fn with_measured_types(inferred: Schema, measured: &[Column]) -> Schema {
    let measured: HashMap<_, _> = measured
        .iter()
        .map(|c| (c.name.as_str(), c.column_type.as_str()))
        .collect();
    let fields: Vec<_> = inferred
        .fields()
        .iter()
        .map(|field| {
            let data_type = match measured.get(field.name().as_str()).copied() {
                Some("VARCHAR") => DataType::Utf8,
                Some("BIGINT") => DataType::Int64,
                Some("DOUBLE") => DataType::Float64,
                // Dates and times are written in many ways; keep what the text looks like.
                _ => field.data_type().clone(),
            };
            Field::new(field.name(), data_type, true)
        })
        .collect();
    Schema::new(fields)
}

type Batches = Box<dyn Iterator<Item = std::result::Result<RecordBatch, ArrowError>> + Send>;

/// Run a blocking reader on its own thread, handing over batches as they are asked for.
async fn blocking_scan(
    options: ScanOptions,
    open: impl FnOnce(&ScanOptions) -> Result<(SchemaRef, Batches)> + Send + 'static,
) -> Result<Scan> {
    let limit = options.limit;
    let (schema, batches) = blocking(move || open(&options)).await?;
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
    Ok(Scan::new(schema, batches, limit))
}

/// Lets the `parquet` crate read a [`DatasetFile`]. Every byte it sees is verified.
#[derive(Debug, Clone)]
pub struct ParquetFile(pub DatasetFile);

fn external(error: Error) -> ParquetError {
    ParquetError::External(Box::new(error))
}

impl AsyncFileReader for ParquetFile {
    fn get_bytes(&mut self, range: Range<u64>) -> BoxFuture<'_, parquet::errors::Result<Bytes>> {
        async move { self.0.read_range(range).await.map_err(external) }.boxed()
    }

    fn get_byte_ranges(
        &mut self,
        ranges: Vec<Range<u64>>,
    ) -> BoxFuture<'_, parquet::errors::Result<Vec<Bytes>>> {
        async move { self.0.read_ranges(&ranges).await.map_err(external) }.boxed()
    }

    fn get_metadata<'a>(
        &'a mut self,
        options: Option<&'a ArrowReaderOptions>,
    ) -> BoxFuture<'a, parquet::errors::Result<Arc<ParquetMetaData>>> {
        async move {
            let mut reader = ParquetMetaDataReader::new().with_prefetch_hint(Some(FOOTER_HINT));
            if let Some(options) = options {
                reader = reader
                    .with_metadata_options(Some(options.metadata_options().clone()))
                    .with_column_index_policy(options.column_index_policy())
                    .with_offset_index_policy(options.offset_index_policy());
            } else {
                reader = reader.with_page_index_policy(PageIndexPolicy::Skip);
            }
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

/// A read-only [`ObjectStore`] over the files of one [`Dataset`] version.
#[derive(Debug, Clone)]
pub struct DatasetStore {
    dataset: Dataset,
    index: HashMap<StorePath, usize>,
}

impl fmt::Display for DatasetStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "igloo({})", self.dataset.pinned())
    }
}

const STORE: &str = "igloo";

fn read_only<T>() -> object_store::Result<T> {
    Err(object_store::Error::NotSupported {
        source: "published datasets are read-only".into(),
    })
}

fn store_error(error: Error) -> object_store::Error {
    object_store::Error::Generic {
        store: STORE,
        source: Box::new(error),
    }
}

impl DatasetStore {
    fn meta(&self, location: StorePath, index: usize) -> ObjectMeta {
        let file = &self.dataset.files()[index];
        ObjectMeta {
            location,
            last_modified: self
                .dataset
                .manifest()
                .created_at
                .to_datetime()
                .with_timezone(&Utc),
            size: file.size,
            e_tag: Some(format!("\"{}\"", file.sha256)),
            version: None,
        }
    }

    /// Everything below a prefix, in path order.
    fn below(&self, prefix: Option<&StorePath>) -> Vec<ObjectMeta> {
        let mut found: Vec<_> = self
            .index
            .iter()
            .filter(|(path, _)| prefix.is_none_or(|p| path.prefix_matches(p) && *path != p))
            .map(|(path, index)| self.meta(path.clone(), *index))
            .collect();
        found.sort_by(|a, b| a.location.cmp(&b.location));
        found
    }
}

#[async_trait]
impl ObjectStore for DatasetStore {
    async fn get_opts(
        &self,
        location: &StorePath,
        options: GetOptions,
    ) -> object_store::Result<GetResult> {
        let index = *self
            .index
            .get(location)
            .ok_or_else(|| object_store::Error::NotFound {
                path: location.to_string(),
                source: Box::new(Error::FileNotFound(location.to_string())),
            })?;
        let meta = self.meta(location.clone(), index);
        options.check_preconditions(&meta)?;
        let range = match &options.range {
            Some(range) => range
                .as_range(meta.size)
                .map_err(|e| object_store::Error::Generic {
                    store: STORE,
                    source: Box::new(e),
                })?,
            None => 0..meta.size,
        };
        let payload = if options.head {
            futures::stream::empty().boxed()
        } else {
            let path = &self.dataset.files()[index].path;
            let file = self.dataset.open(path).map_err(store_error)?;
            if range == (0..meta.size) {
                // All of it: check the sha256 too, and leave it in the cache.
                file.whole().await.map_err(store_error)?;
            }
            futures::stream::iter(segments(range.clone()))
                .then(move |part| {
                    let file = file.clone();
                    async move { file.read_range(part).await.map_err(store_error) }
                })
                .boxed()
        };
        Ok(GetResult {
            payload: GetResultPayload::Stream(payload),
            meta,
            range,
            attributes: Attributes::default(),
            extensions: Extensions::default(),
        })
    }

    async fn get_ranges(
        &self,
        location: &StorePath,
        ranges: &[Range<u64>],
    ) -> object_store::Result<Vec<Bytes>> {
        let index = *self
            .index
            .get(location)
            .ok_or_else(|| object_store::Error::NotFound {
                path: location.to_string(),
                source: Box::new(Error::FileNotFound(location.to_string())),
            })?;
        let file = self
            .dataset
            .open(&self.dataset.files()[index].path)
            .map_err(store_error)?;
        file.read_ranges(ranges).await.map_err(store_error)
    }

    fn list(
        &self,
        prefix: Option<&StorePath>,
    ) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
        futures::stream::iter(self.below(prefix).into_iter().map(Ok)).boxed()
    }

    async fn list_with_delimiter(
        &self,
        prefix: Option<&StorePath>,
    ) -> object_store::Result<ListResult> {
        let depth = prefix.map_or(0, |prefix| prefix.parts().count());
        let mut directories = BTreeSet::new();
        let mut objects = Vec::new();
        for meta in self.below(prefix) {
            if meta.location.parts().count() == depth + 1 {
                objects.push(meta);
            } else {
                directories.insert(meta.location.parts().take(depth + 1).collect::<StorePath>());
            }
        }
        Ok(ListResult {
            common_prefixes: directories.into_iter().collect(),
            objects,
            extensions: Extensions::default(),
        })
    }

    async fn put_opts(
        &self,
        _: &StorePath,
        _: PutPayload,
        _: PutOptions,
    ) -> object_store::Result<PutResult> {
        read_only()
    }

    async fn put_multipart_opts(
        &self,
        _: &StorePath,
        _: PutMultipartOptions,
    ) -> object_store::Result<Box<dyn MultipartUpload>> {
        read_only()
    }

    fn delete_stream(
        &self,
        locations: BoxStream<'static, object_store::Result<StorePath>>,
    ) -> BoxStream<'static, object_store::Result<StorePath>> {
        locations
            .map(|location| location.and_then(|_| read_only()))
            .boxed()
    }

    async fn copy_opts(
        &self,
        _: &StorePath,
        _: &StorePath,
        _: CopyOptions,
    ) -> object_store::Result<()> {
        read_only()
    }
}
