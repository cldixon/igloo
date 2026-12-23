//! SQL over one dataset, computed here by DataFusion.
//!
//! Only the files the SQL names are opened. Parquet goes through the dataset's object store, so
//! DataFusion prunes row groups and fetches just the columns it needs, every byte verified. The
//! text formats have no way to read a part, so they are fetched whole and streamed.

use std::{fmt, sync::Arc, time::Duration};

use arrow_array::RecordBatch;
use arrow_schema::{Schema, SchemaRef};
use datafusion::{
    catalog::{TableProvider, streaming::StreamingTable},
    datasource::{
        file_format::parquet::ParquetFormat,
        listing::{ListingOptions, ListingTable, ListingTableConfig, ListingTableUrl},
    },
    error::{DataFusionError, Result},
    execution::{
        SendableRecordBatchStream, TaskContext,
        disk_manager::{DiskManagerBuilder, DiskManagerMode},
        runtime_env::RuntimeEnvBuilder,
    },
    physical_plan::{stream::RecordBatchStreamAdapter, streaming::PartitionStream},
    prelude::{SQLOptions, SessionConfig, SessionContext},
    sql::{parser::Statement, sqlparser::ast::Statement as SqlStatement},
};
use futures::{StreamExt, TryStreamExt};
use igloo_core::{Dataset, DatasetFile, Format, arrow::ScanOptions};
use object_store::path::Path;
use url::Url;

use crate::table::tabular;

/// The table that is all of a dataset's files together.
pub const ALL: &str = "data";
const STORE: &str = "igloo://dataset/";
const MEMORY: usize = 1024 * 1024 * 1024;
const TIME: Duration = Duration::from_secs(120);

/// Run one read-only statement. Returns at most `limit` rows.
pub async fn query(
    dataset: &Dataset,
    sql: &str,
    limit: usize,
) -> Result<(SchemaRef, Vec<RecordBatch>)> {
    let run = async {
        let context = context(dataset)?;
        let state = context.state();
        let dialect = state.config_options().sql_parser.dialect;
        let statement = state.sql_to_statement(sql, &dialect)?;
        if !is_query(&statement) {
            return Err(DataFusionError::Plan(
                "only a single SELECT statement is allowed".into(),
            ));
        }
        for table in state.resolve_table_references(&statement)? {
            let provider = table_named(dataset, &context, table.table()).await?;
            context.register_table(table, provider)?;
        }
        let read_only = SQLOptions::new()
            .with_allow_ddl(false)
            .with_allow_dml(false)
            .with_allow_copy(false)
            .with_allow_statements(false);
        let frame = context
            .sql_with_options(sql, read_only)
            .await?
            .limit(0, Some(limit))?;
        let schema = Arc::new(frame.schema().as_arrow().clone());
        Ok((schema, frame.collect().await?))
    };
    tokio::time::timeout(TIME, run).await.unwrap_or_else(|_| {
        Err(DataFusionError::Execution(format!(
            "stopped after {} seconds",
            TIME.as_secs()
        )))
    })
}

/// The options given to DataFusion refuse the rest too. This says so before looking for tables.
fn is_query(statement: &Statement) -> bool {
    match statement {
        Statement::Statement(statement) => matches!(**statement, SqlStatement::Query(_)),
        Statement::Explain(explain) => is_query(&explain.statement),
        _ => false,
    }
}

fn context(dataset: &Dataset) -> Result<SessionContext> {
    let mut config = SessionConfig::new();
    // Column names are data here: keep them as written, so that `Site` need not be quoted.
    config.options_mut().sql_parser.enable_ident_normalization = false;
    let runtime = RuntimeEnvBuilder::new()
        .with_memory_limit(MEMORY, 1.0)
        // Nothing from a private dataset may end up in a temporary file.
        .with_disk_manager_builder(
            DiskManagerBuilder::default().with_mode(DiskManagerMode::Disabled),
        )
        .build_arc()?;
    let context = SessionContext::new_with_config_rt(config, runtime);
    let store = Url::parse(STORE).expect("a constant URL");
    context.register_object_store(&store, Arc::new(dataset.object_store()));
    Ok(context)
}

async fn table_named(
    dataset: &Dataset,
    context: &SessionContext,
    name: &str,
) -> Result<Arc<dyn TableProvider>> {
    let mut files = tabular(dataset);
    if let Some(index) = files.iter().position(|file| file.entry().path == name) {
        files = vec![files.swap_remove(index)];
    } else if name != ALL || files.is_empty() {
        let names: Vec<_> = files
            .iter()
            .take(20)
            .map(|file| format!("{:?}", file.entry().path))
            .collect();
        return Err(DataFusionError::Plan(format!(
            "there is no table {name:?}. Use {ALL} for all files together, or a file by its \
             quoted path. Files that can be queried: {}",
            names.join(", ")
        )));
    }
    if files
        .iter()
        .all(|file| file.format() == Some(Format::Parquet))
    {
        parquet_table(context, &files).await
    } else {
        streaming_table(files).await
    }
}

async fn parquet_table(
    context: &SessionContext,
    files: &[DatasetFile],
) -> Result<Arc<dyn TableProvider>> {
    let options = ListingOptions::new(Arc::new(ParquetFormat::default())).with_file_extension("");
    let state = context.state();
    let mut paths = Vec::new();
    let mut schemas = Vec::new();
    for file in files {
        let path = file_url(&file.entry().path)?;
        schemas.push(options.infer_schema(&state, &path).await?);
        paths.push(path);
    }
    let schema = same_schema(files, schemas)?;
    let config = ListingTableConfig::new_with_multi_paths(paths)
        .with_listing_options(options)
        .with_schema(schema);
    Ok(Arc::new(ListingTable::try_new(config)?))
}

/// The object store names a file by its path, percent-encoded where needed. DataFusion decodes the
/// URL once, so encode it once more.
fn file_url(path: &str) -> Result<ListingTableUrl> {
    let mut url = Url::parse(STORE).expect("a constant URL");
    url.path_segments_mut()
        .expect("the URL has a host")
        .clear()
        .extend(
            Path::from(path)
                .parts()
                .map(|part| part.as_ref().to_owned()),
        );
    ListingTableUrl::try_new(url, None)
}

async fn streaming_table(files: Vec<DatasetFile>) -> Result<Arc<dyn TableProvider>> {
    let mut schemas = Vec::new();
    for file in &files {
        let scan = file.scan(ScanOptions::default()).await.map_err(external)?;
        schemas.push(scan.schema());
    }
    let schema = same_schema(&files, schemas)?;
    let partitions = files
        .into_iter()
        .map(|file| {
            Arc::new(FilePartition {
                file,
                schema: schema.clone(),
            }) as Arc<dyn PartitionStream>
        })
        .collect();
    Ok(Arc::new(StreamingTable::try_new(schema, partitions)?))
}

fn same_schema(files: &[DatasetFile], schemas: Vec<SchemaRef>) -> Result<SchemaRef> {
    let columns = |schema: &Schema| -> Vec<_> {
        let fields = schema.fields().iter();
        fields
            .map(|f| (f.name().clone(), f.data_type().clone()))
            .collect()
    };
    let first = columns(&schemas[0]);
    for (file, schema) in files.iter().zip(&schemas) {
        if columns(schema) != first {
            return Err(DataFusionError::Plan(format!(
                "the files do not have the same columns ({:?} differs from {:?}), so they cannot \
                 be queried together as {ALL}. Query one by its quoted path, such as FROM {:?}",
                file.entry().path,
                files[0].entry().path,
                files[0].entry().path,
            )));
        }
    }
    // A column may hold nulls if it may in any file. Metadata differs harmlessly.
    let fields: Vec<_> = first
        .into_iter()
        .enumerate()
        .map(|(index, (name, data_type))| {
            let nullable = schemas.iter().any(|s| s.field(index).is_nullable());
            arrow_schema::Field::new(name, data_type, nullable)
        })
        .collect();
    Ok(Arc::new(Schema::new(fields)))
}

fn external(error: igloo_core::Error) -> DataFusionError {
    DataFusionError::External(Box::new(error))
}

/// One file as a partition of a table.
struct FilePartition {
    file: DatasetFile,
    schema: SchemaRef,
}

impl fmt::Debug for FilePartition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.file)
    }
}

impl PartitionStream for FilePartition {
    fn schema(&self) -> &SchemaRef {
        &self.schema
    }

    fn execute(&self, _: Arc<TaskContext>) -> SendableRecordBatchStream {
        let file = self.file.clone();
        let schema = self.schema.clone();
        let batches = futures::stream::once(async move {
            let scan = file.scan(ScanOptions::default()).await.map_err(external)?;
            let batches = scan.map(move |batch| {
                let columns = batch.map_err(external)?.columns().to_vec();
                Ok(RecordBatch::try_new(schema.clone(), columns)?)
            });
            Ok::<_, DataFusionError>(batches)
        })
        .try_flatten();
        Box::pin(RecordBatchStreamAdapter::new(self.schema.clone(), batches))
    }
}
