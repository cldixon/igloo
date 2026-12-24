//! SQL over datasets, computed here by DataFusion.
//!
//! Only the files the SQL names are opened. Of Parquet, DataFusion skips row groups by their
//! statistics and fetches just the columns it needs. SQL can reach nothing else: no other
//! addresses, no local files, and nothing is ever written.

use std::{collections::BTreeMap, fmt, sync::Arc, time::Duration};

use arrow_array::RecordBatch;
use arrow_schema::SchemaRef;
use async_trait::async_trait;
use datafusion::{
    catalog::{Session, TableProvider},
    common::TableReference,
    datasource::{
        TableType,
        file_format::parquet::ParquetFormat,
        listing::{ListingOptions, ListingTable, ListingTableConfig, ListingTableUrl},
    },
    error::DataFusionError,
    execution::{
        SendableRecordBatchStream, TaskContext,
        disk_manager::{DiskManagerBuilder, DiskManagerMode},
        runtime_env::RuntimeEnvBuilder,
    },
    logical_expr::Expr,
    physical_plan::{
        ExecutionPlan,
        stream::RecordBatchStreamAdapter,
        streaming::{PartitionStream, StreamingTableExec},
    },
    prelude::{SQLOptions, SessionConfig, SessionContext},
    sql::{parser::Statement, sqlparser::ast::Statement as SqlStatement},
};
use futures::{StreamExt, TryStreamExt, stream::BoxStream};
use object_store::{
    Attributes, CopyOptions, Extensions, GetOptions, GetResult, GetResultPayload, ListResult,
    MultipartUpload, ObjectMeta, ObjectStore, PutMultipartOptions, PutOptions, PutPayload,
    PutResult, path::Path,
};
use url::Url;

use crate::{
    arrow::{Format, ScanOptions, common_schema},
    client::Client,
    dataset::{Dataset, RemoteFile, TAIL},
    error::{Error, Result, find},
    name::{Kind, Place},
};

/// Memory for joins, sorts and groups. Nothing spills to the disk.
const MEMORY: usize = 2 * 1024 * 1024 * 1024;

/// What a query found.
#[derive(Debug, Clone)]
pub struct Answer {
    pub schema: SchemaRef,
    pub batches: Vec<RecordBatch>,
    /// There were more rows than the limit.
    pub more: bool,
}

impl Answer {
    pub fn rows(&self) -> usize {
        self.batches.iter().map(RecordBatch::num_rows).sum()
    }
}

/// Run one SELECT statement. A dataset is a table, and so is one of its files in double quotes:
/// `flows`, `"flows/2026/may.parquet"`, `"data.example.com/flows"`.
pub async fn query(
    client: &Client,
    sql: &str,
    limit: Option<usize>,
    time: Option<Duration>,
) -> Result<Answer> {
    let run = run(client, sql, limit);
    let Some(time) = time else { return run.await };
    tokio::time::timeout(time, run).await.unwrap_or_else(|_| {
        Err(Error::Sql(format!(
            "stopped after {} seconds; ask for less",
            time.as_secs()
        )))
    })
}

async fn run(client: &Client, sql: &str, limit: Option<usize>) -> Result<Answer> {
    let failed = |error: DataFusionError| explain(error, sql);
    let context = context().map_err(failed)?;
    let state = context.state();
    let dialect = state.config_options().sql_parser.dialect;
    let statement = state.sql_to_statement(sql, &dialect).map_err(failed)?;
    if !is_query(&statement) {
        return Err(Error::Sql("only a single SELECT statement can run".into()));
    }
    let tables = state.resolve_table_references(&statement).map_err(failed)?;
    let mut opened = Opened::new(client);
    let mut found = Vec::new();
    for table in tables {
        found.push((opened.files(&table).await?, table));
    }
    let files: Vec<_> = found.iter().flat_map(|(files, _)| files).cloned().collect();
    context.register_object_store(&store_url(), Arc::new(Files(files)));
    let mut first = 0;
    for (files, table) in found {
        let count = files.len();
        let provider = provider(files, first).await?;
        first += count;
        context.register_table(table, provider).map_err(failed)?;
    }

    let read_only = SQLOptions::new()
        .with_allow_ddl(false)
        .with_allow_dml(false)
        .with_allow_copy(false)
        .with_allow_statements(false);
    let mut frame = context
        .sql_with_options(sql, read_only)
        .await
        .map_err(failed)?;
    if let Some(limit) = limit {
        // One more, to know whether there is more.
        frame = frame.limit(0, Some(limit + 1)).map_err(failed)?;
    }
    let schema = Arc::new(frame.schema().as_arrow().clone());
    let batches = frame.collect().await.map_err(failed)?;
    let mut answer = Answer {
        schema,
        batches,
        more: false,
    };
    if let Some(limit) = limit {
        answer.more = answer.rows() > limit;
        let mut left = limit;
        for batch in &mut answer.batches {
            let rows = batch.num_rows().min(left);
            *batch = batch.slice(0, rows);
            left -= rows;
        }
    }
    Ok(answer)
}

/// The options given to DataFusion refuse the rest too. This says so before looking for tables.
fn is_query(statement: &Statement) -> bool {
    match statement {
        Statement::Statement(statement) => matches!(**statement, SqlStatement::Query(_)),
        Statement::Explain(explain) => is_query(&explain.statement),
        _ => false,
    }
}

fn context() -> Result<SessionContext, DataFusionError> {
    let mut config = SessionConfig::new().with_information_schema(false);
    // Column names are data here: keep them as written, so that `Site` need not be quoted.
    config.options_mut().sql_parser.enable_ident_normalization = false;
    let runtime = RuntimeEnvBuilder::new()
        .with_memory_limit(MEMORY, 1.0)
        .with_disk_manager_builder(
            DiskManagerBuilder::default().with_mode(DiskManagerMode::Disabled),
        )
        .build_arc()?;
    // SQL has no way to name a local file as things are. This makes sure.
    let local = Url::parse("file:///").expect("a constant URL");
    runtime.deregister_object_store(&local)?;
    Ok(SessionContext::new_with_config_rt(config, runtime))
}

/// An error in the words of whoever wrote the SQL.
fn explain(error: DataFusionError, sql: &str) -> Error {
    if let Some(ours) = find(&error) {
        return Error::Sql(match ours.hint() {
            Some(hint) => format!("{ours} {hint}"),
            None => ours.to_string(),
        });
    }
    let mut text = match &error {
        DataFusionError::Collection(errors) if !errors.is_empty() => {
            errors[0].strip_backtrace().to_string()
        }
        error => error.strip_backtrace(),
    };
    for prefix in ["Error during planning: ", "SQL error: ", "Schema error: "] {
        text = text.replace(prefix, "");
    }
    if matches!(error.find_root(), DataFusionError::SQL(..)) && !sql.contains('"') {
        text += ". Names with -, / or . in them need double quotes, as in \"river-flows\"";
    }
    Error::Sql(text)
}

/// The datasets a query names, each looked up once.
struct Opened<'a> {
    client: &'a Client,
    datasets: BTreeMap<String, Dataset>,
}

impl<'a> Opened<'a> {
    fn new(client: &'a Client) -> Self {
        Self {
            client,
            datasets: BTreeMap::new(),
        }
    }

    /// The files of a table: all tables of a dataset, or one.
    async fn files(&mut self, table: &TableReference) -> Result<Vec<RemoteFile>> {
        let TableReference::Bare { table: name } = table else {
            let parts = match table {
                TableReference::Full {
                    catalog,
                    schema,
                    table,
                } => format!("{catalog}.{schema}.{table}"),
                table => table.to_string().replace('"', ""),
            };
            return Err(Error::Sql(format!(
                "write names with dots in double quotes, all in one: \"{parts}\""
            )));
        };
        let place = match name.parse::<Place>() {
            Ok(place) => place,
            Err(error) => {
                let known = self.known(None).await;
                return Err(Error::Sql(format!(
                    "there is no table {name:?}: {error}{known}"
                )));
            }
        };
        let dataset = self.open(&place, name).await?;
        let tables = dataset.tables();
        let options = || {
            let start = match &place.instance {
                Some(address) => format!("{address}/"),
                None => String::new(),
            };
            let names: Vec<_> = tables
                .iter()
                .take(20)
                .map(|file| match &place.kind {
                    Kind::Dataset(slug) => format!("\"{start}{slug}/{}\"", file.path()),
                    Kind::Share(_) => format!("the link followed by /{}", file.path()),
                })
                .collect();
            match tables.len() {
                0 => " It has no files that are tables.".into(),
                n if n > 20 => format!(" Tables in it: {}, and {} more.", names.join(", "), n - 20),
                _ => format!(" Tables in it: {}.", names.join(", ")),
            }
        };
        if place.path.is_empty() {
            if tables.is_empty() {
                return Err(Error::Sql(format!("{name} has no files that are tables.")));
            }
            return match common_schema(&tables).await {
                Err(error @ Error::DifferentColumns { .. }) => Err(Error::Sql(format!(
                    "{name} is not one table: {error}. Name one file.{}",
                    options()
                ))),
                Err(error) => Err(error),
                Ok(_) => Ok(tables),
            };
        }
        let one = tables.iter().find(|file| file.path() == place.path);
        match one {
            Some(file) => Ok(vec![file.clone()]),
            None => Err(Error::Sql(format!(
                "there is no table {name:?}.{}",
                options()
            ))),
        }
    }

    async fn open(&mut self, place: &Place, name: &str) -> Result<Dataset> {
        let handle = self.client.handle(place).await?;
        let key = handle.file_url("").to_string();
        if let Some(dataset) = self.datasets.get(&key) {
            return Ok(dataset.clone());
        }
        match handle.open().await {
            Ok(dataset) => {
                self.datasets.insert(key, dataset.clone());
                Ok(dataset)
            }
            Err(error) if error.code() == Some("NotFound") => {
                let known = self.known(Some(place)).await;
                let hint = error.hint().map(|h| format!(" {h}")).unwrap_or_default();
                Err(Error::Sql(format!(
                    "there is no table {name:?}.{known}{hint}"
                )))
            }
            Err(error) => Err(error),
        }
    }

    /// What could have been meant.
    async fn known(&self, place: Option<&Place>) -> String {
        let address = place.and_then(|place| place.instance.as_ref());
        let names = async {
            let instance = self.client.instance(address).await?;
            let found = instance.datasets(None).await?.into_iter().take(20);
            let name = |slug: String| match address {
                Some(address) => format!("\"{address}/{slug}\""),
                None if slug.contains('-') => format!("\"{slug}\""),
                None => slug,
            };
            Ok::<Vec<_>, Error>(found.map(|dataset| name(dataset.slug)).collect())
        };
        match names.await {
            Ok(names) if !names.is_empty() => format!(" Datasets: {}.", names.join(", ")),
            _ => String::new(),
        }
    }
}

const STORE: &str = "igloo";

fn store_url() -> Url {
    Url::parse("igloo://files/").expect("a constant URL")
}

/// The table for some files, which are in the store from number `first` on.
async fn provider(files: Vec<RemoteFile>, first: usize) -> Result<Arc<dyn TableProvider>> {
    let schema = common_schema(&files).await?;
    if files.iter().any(|f| f.format() != Some(Format::Parquet)) {
        return Ok(Arc::new(Streamed { files, schema }));
    }
    let failed = |error| explain(error, "\"");
    let paths = (first..first + files.len())
        .map(|number| ListingTableUrl::parse(format!("{}{number}", store_url())));
    // The same as is fetched to find the columns, so that it is fetched once.
    let format = ParquetFormat::default().with_metadata_size_hint(Some(TAIL));
    let options = ListingOptions::new(Arc::new(format)).with_file_extension("");
    let config =
        ListingTableConfig::new_with_multi_paths(paths.collect::<Result<_, _>>().map_err(failed)?)
            .with_listing_options(options)
            .with_schema(schema);
    Ok(Arc::new(ListingTable::try_new(config).map_err(failed)?))
}

/// Files of formats that are read from start to end.
#[derive(Debug)]
struct Streamed {
    files: Vec<RemoteFile>,
    schema: SchemaRef,
}

#[async_trait]
impl TableProvider for Streamed {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        _: &dyn Session,
        projection: Option<&[usize]>,
        _: &[Expr],
        limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>, DataFusionError> {
        let schema = match projection {
            Some(columns) => Arc::new(self.schema.project(columns)?),
            None => self.schema.clone(),
        };
        let partitions = self.files.iter().map(|file| {
            let (file, schema) = (file.clone(), schema.clone());
            Arc::new(Partition {
                file,
                schema,
                limit,
            }) as Arc<dyn PartitionStream>
        });
        let plan = StreamingTableExec::try_new(
            schema.clone(),
            partitions.collect(),
            None,
            [],
            false,
            limit,
        )?;
        Ok(Arc::new(plan))
    }
}

#[derive(Debug)]
struct Partition {
    file: RemoteFile,
    /// Only the columns that are needed.
    schema: SchemaRef,
    limit: Option<usize>,
}

impl PartitionStream for Partition {
    fn schema(&self) -> &SchemaRef {
        &self.schema
    }

    fn execute(&self, _: Arc<TaskContext>) -> SendableRecordBatchStream {
        let external = |error: Error| DataFusionError::External(Box::new(error));
        let (file, schema, limit) = (self.file.clone(), self.schema.clone(), self.limit);
        let batches = futures::stream::once(async move {
            let columns = schema.fields().iter().map(|f| f.name().clone()).collect();
            let options = ScanOptions {
                columns: Some(columns),
                limit,
            };
            let scan = file.scan(options).await.map_err(external)?;
            Ok::<_, DataFusionError>(scan.shaped(schema, None).map_err(external))
        });
        let batches = batches.try_flatten();
        Box::pin(RecordBatchStreamAdapter::new(self.schema.clone(), batches))
    }
}

/// The Parquet files of a query as an [`ObjectStore`], each named by its number.
#[derive(Debug)]
struct Files(Vec<RemoteFile>);

impl fmt::Display for Files {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(STORE)
    }
}

fn store_error(error: Error) -> object_store::Error {
    object_store::Error::Generic {
        store: STORE,
        source: Box::new(error),
    }
}

fn read_only() -> object_store::Error {
    object_store::Error::NotSupported {
        source: "datasets are read-only here".into(),
    }
}

impl Files {
    fn file(&self, location: &Path) -> object_store::Result<&RemoteFile> {
        let number = location.as_ref().parse::<usize>().ok();
        let file = number.and_then(|number| self.0.get(number));
        file.ok_or_else(|| store_error(Error::FileNotFound(location.to_string())))
    }
}

#[async_trait]
impl ObjectStore for Files {
    async fn get_opts(
        &self,
        location: &Path,
        options: GetOptions,
    ) -> object_store::Result<GetResult> {
        let file = self.file(location)?;
        let modified = file.entry().last_modified.as_deref();
        let meta = ObjectMeta {
            location: location.clone(),
            last_modified: modified.and_then(|m| m.parse().ok()).unwrap_or_default(),
            size: file.size(),
            e_tag: file.entry().etag.clone(),
            version: None,
        };
        let range = match &options.range {
            Some(range) => range
                .as_range(meta.size)
                .map_err(|e| store_error(Error::Unsupported(e.to_string())))?,
            None => 0..meta.size,
        };
        let payload = if options.head {
            futures::stream::empty().boxed()
        } else {
            let bytes = file.read_part(range.clone()).await.map_err(store_error)?;
            futures::stream::once(async { Ok(bytes) }).boxed()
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
        location: &Path,
        ranges: &[std::ops::Range<u64>],
    ) -> object_store::Result<Vec<bytes::Bytes>> {
        let file = self.file(location)?;
        file.read_parts(ranges).await.map_err(store_error)
    }

    fn list(&self, _: Option<&Path>) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
        futures::stream::empty().boxed()
    }

    async fn list_with_delimiter(&self, _: Option<&Path>) -> object_store::Result<ListResult> {
        Err(read_only())
    }

    async fn put_opts(
        &self,
        _: &Path,
        _: PutPayload,
        _: PutOptions,
    ) -> object_store::Result<PutResult> {
        Err(read_only())
    }

    async fn put_multipart_opts(
        &self,
        _: &Path,
        _: PutMultipartOptions,
    ) -> object_store::Result<Box<dyn MultipartUpload>> {
        Err(read_only())
    }

    fn delete_stream(
        &self,
        locations: BoxStream<'static, object_store::Result<Path>>,
    ) -> BoxStream<'static, object_store::Result<Path>> {
        locations.map(|_| Err(read_only())).boxed()
    }

    async fn copy_opts(&self, _: &Path, _: &Path, _: CopyOptions) -> object_store::Result<()> {
        Err(read_only())
    }
}
