//! Files as Arrow, and SQL.

mod common;

use std::{io::Write, sync::Arc, time::Duration};

use arrow_array::{ArrayRef, Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_cast::display::array_value_to_string;
use common::{Instance, SHARE, TOKEN};
use igloo_core::{
    Client, Error, SignIns, Token,
    arrow::{ScanOptions, scan_files},
    sql::{self, Answer},
};
use parquet::{arrow::ArrowWriter, file::properties::WriterProperties};

async fn setup() -> (Arc<Instance>, Client, tempfile::TempDir) {
    let instance = Instance::start().await;
    let dir = tempfile::tempdir().unwrap();
    let client = Client::new(SignIns::new(dir.path(), false))
        .unwrap()
        .retry_delay(Duration::from_millis(1))
        .unwrap()
        .with_token(instance.url.parse().unwrap(), Token::new(TOKEN).unwrap())
        .default_instance(instance.url.parse().unwrap());
    (instance, client, dir)
}

/// Rows of an ID, a site and incompressible padding, in groups of 10,000.
fn parquet_file(start: i64, rows: i64) -> Vec<u8> {
    let ids = start..start + rows;
    let noise = |i: i64| (i.wrapping_mul(0x5DEE_CE66_D1CE_4E5B) ^ (i << 7)) as f64 / 7.0;
    let columns: [(&str, ArrayRef); 3] = [
        ("id", Arc::new(ids.clone().collect::<Int64Array>())),
        (
            "Site",
            Arc::new(StringArray::from_iter_values(
                ids.clone().map(|i| format!("s{}", i % 3)),
            )),
        ),
        (
            "noise",
            Arc::new(
                ids.map(noise)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .collect::<Float64Array>(),
            ),
        ),
    ];
    let batch = RecordBatch::try_from_iter(columns).unwrap();
    let properties = WriterProperties::builder()
        .set_max_row_group_row_count(Some(10_000))
        .build();
    let mut writer = ArrowWriter::try_new(Vec::new(), batch.schema(), Some(properties)).unwrap();
    writer.write(&batch).unwrap();
    writer.into_inner().unwrap()
}

fn text(answer: &Answer) -> Vec<String> {
    let mut rows = vec![];
    for batch in &answer.batches {
        for row in 0..batch.num_rows() {
            let cells = batch.columns().iter();
            let cells = cells.map(|c| array_value_to_string(c, row).unwrap());
            rows.push(cells.collect::<Vec<_>>().join("|"));
        }
    }
    rows
}

async fn ask(client: &Client, sql: &str) -> Vec<String> {
    text(
        &sql::query(client, sql, None, None)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}")),
    )
}

async fn refused(client: &Client, sql: &str) -> String {
    match sql::query(client, sql, None, None).await {
        Err(error) => error.to_string(),
        Ok(answer) => panic!("{sql} worked: {:?}", text(&answer)),
    }
}

#[tokio::test]
async fn a_dataset_is_a_table() {
    let (instance, client, _dir) = setup().await;
    let sql = "select site, SUM(flow) as total from flows group by site order by site";
    assert_eq!(ask(&client, sql).await, ["a|4.5", "b|2.0", "c|"]);
    assert_eq!(ask(&client, "select count(*) from flows").await, ["4"]);
    assert_eq!(
        ask(&client, "select flow from \"flows/2026/may.csv\" limit 1").await,
        ["1.5"]
    );
    let full = format!("select zip from \"{}/drafts\"", instance.host());
    assert_eq!(ask(&client, &full).await, ["01234"], "a leading zero stays");
    let share = format!(
        "select n from \"{}/s/{SHARE}/a b/zip codes.csv\"",
        instance.url
    );
    assert_eq!(ask(&client, &share).await, ["1"]);
    let join =
        "with d as (select n from drafts) select f.site from flows f join d on f.flow = d.n + 1";
    assert_eq!(ask(&client, join).await, ["b"]);

    let limited = sql::query(&client, "select site from flows", Some(3), None)
        .await
        .unwrap();
    assert_eq!((limited.rows(), limited.more), (3, true));
    let all = sql::query(&client, "select site from flows", Some(4), None)
        .await
        .unwrap();
    assert_eq!((all.rows(), all.more), (4, false));
}

#[tokio::test]
async fn other_formats() {
    let (instance, client, _dir) = setup().await;
    let put = |name: &str, bytes: Vec<u8>| instance.bucket.put(name, bytes);
    instance.add("mixed", true, serde_json::json!({}));
    put("mixed/a.tsv", b"id\tSite\n1\ta\n".to_vec());
    put(
        "mixed/b.jsonl",
        b"{\"Site\":\"b\",\"id\":2}\n{\"id\":3}\n".to_vec(),
    );
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(b"id,Site\n4,c\n").unwrap();
    put("mixed/c.csv.gz", gzip.finish().unwrap());
    let batch = RecordBatch::try_from_iter([
        ("id", Arc::new(Int64Array::from(vec![5])) as ArrayRef),
        ("Site", Arc::new(StringArray::from(vec!["d"])) as ArrayRef),
    ])
    .unwrap();
    let mut ipc = arrow_ipc::writer::FileWriter::try_new(Vec::new(), &batch.schema()).unwrap();
    ipc.write(&batch).unwrap();
    ipc.finish().unwrap();
    put("mixed/d.arrow", ipc.into_inner().unwrap());
    let mut parquet = ArrowWriter::try_new(Vec::new(), batch.schema(), None).unwrap();
    parquet.write(&batch).unwrap();
    put("mixed/e.parquet", parquet.into_inner().unwrap());

    let rows = ask(&client, "select id, Site from mixed order by id").await;
    assert_eq!(rows, ["1|a", "2|b", "3|", "4|c", "5|d", "5|d"]);
    assert_eq!(ask(&client, "select count(*) from mixed").await, ["6"]);

    let dataset = client.open("mixed").await.unwrap();
    let options = ScanOptions {
        columns: Some(vec!["Site".into()]),
        limit: Some(4),
    };
    let scan = scan_files(dataset.tables(), options).await.unwrap();
    assert_eq!(scan.schema().fields().len(), 1);
    let batches = scan.collect().await.unwrap();
    assert_eq!(batches.iter().map(RecordBatch::num_rows).sum::<usize>(), 4);
    let wrong = ScanOptions {
        columns: Some(vec!["site".into()]),
        limit: None,
    };
    let error = scan_files(dataset.tables(), wrong)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("there are id, Site"), "{error}");
}

#[tokio::test]
async fn parquet_costs_only_what_is_needed() {
    let (instance, client, _dir) = setup().await;
    instance.add("big", true, serde_json::json!({}));
    instance
        .bucket
        .put("big/a.parquet", parquet_file(0, 100_000));
    instance
        .bucket
        .put("big/b.parquet", parquet_file(100_000, 100_000));
    let whole: usize = instance
        .bucket
        .objects
        .lock()
        .unwrap()
        .iter()
        .filter(|(key, _)| key.starts_with("big/"))
        .map(|(_, bytes)| bytes.len())
        .sum();
    let fetched = || {
        let mut seen = instance.bucket.seen.lock().unwrap();
        let bytes = seen.drain(..).map(|request| {
            let range = request.header("range")[6..]
                .split_once('-')
                .map(|(a, b)| (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap()));
            let (from, to) = range.unwrap();
            to + 1 - from
        });
        bytes.sum::<usize>()
    };
    assert_eq!(ask(&client, "select count(*) from big").await, ["200000"]);
    let footers = fetched();
    assert!(footers <= 2 * 64 * 1024, "{footers}");
    let sql = "select id, noise is null from big where id = 150005";
    assert_eq!(ask(&client, sql).await, ["150005|false"]);
    let bytes = fetched();
    assert!(bytes < whole / 5, "{bytes} of {whole}");

    let dataset = client.open("big").await.unwrap();
    let options = ScanOptions {
        columns: Some(vec!["Site".into(), "id".into()]),
        limit: Some(5),
    };
    let scan = scan_files(dataset.tables(), options).await.unwrap();
    assert_eq!(
        scan.schema().field(0).name(),
        "Site",
        "in the order asked for"
    );
    let batches = scan.collect().await.unwrap();
    assert_eq!(batches.iter().map(RecordBatch::num_rows).sum::<usize>(), 5);
    let bytes = fetched();
    assert!(bytes < whole / 5, "{bytes} of {whole}");
}

#[tokio::test]
async fn sql_reaches_nothing_else() {
    let (instance, client, dir) = setup().await;
    let secret = dir.path().join("secret.csv");
    std::fs::write(&secret, "a\n1\n").unwrap();
    let secret = secret.display();
    let written = dir.path().join("written.csv");
    for sql in [
        format!("select * from '{secret}'"),
        format!("select * from \"{secret}\""),
        format!("select * from \"file://{secret}\""),
        format!("select * from read_csv('{secret}')"),
        format!("create external table x stored as csv location '{secret}'"),
        format!("copy (select 1) to '{}'", written.display()),
        "create table x as select 1".into(),
        "insert into flows values ('x', 1)".into(),
        "drop table flows".into(),
        "set datafusion.execution.batch_size = 1".into(),
        "select 1; select 2".into(),
        "select * from information_schema.tables".into(),
        "select * from \"http://169.254.169.254/latest\"".into(),
        "select * from \"igloo://files/0\"".into(),
    ] {
        refused(&client, &sql).await;
    }
    assert!(!written.exists());
    assert!(instance.requests("POST").is_empty());
}

#[tokio::test]
async fn errors_help() {
    let (instance, client, _dir) = setup().await;
    let error = refused(&client, "select * from flow").await;
    assert!(
        error.contains("no table \"flow\"") && error.contains("drafts, flows"),
        "{error}"
    );
    let error = refused(&client, "select * from \"flows/may.csv\"").await;
    assert!(error.contains("\"flows/2026/may.csv\""), "{error}");
    let error = refused(&client, "select * from river-flows").await;
    assert!(error.contains("double quotes"), "{error}");
    let error = refused(&client, "select * from data.example.com").await;
    assert!(error.contains("double quotes"), "{error}");
    let error = refused(&client, "select nope from flows").await;
    assert!(error.contains("nope") && error.contains("flow"), "{error}");
    instance.bucket.put("flows/gauges.csv", "id\n1\n");
    let error = refused(&client, "select * from flows").await;
    assert!(
        error.contains("not one table") && error.contains("\"flows/gauges.csv\""),
        "{error}"
    );
    instance.bucket.put("flows/bad.csv", "a,b\n1\n");
    let error = refused(&client, "select * from \"flows/bad.csv\"").await;
    assert!(error.contains("not a CSV file"), "{error}");

    let dataset = client.open("flows").await.unwrap();
    let error = scan_files(dataset.tables(), ScanOptions::default())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        Error::Unsupported(_) | Error::DifferentColumns { .. }
    ));
}
