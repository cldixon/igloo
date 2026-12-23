//! Tables: Parquet through verified range requests, the text formats, and the object store.
#![cfg(feature = "arrow")]

mod common;

use std::sync::{Arc, atomic::Ordering::SeqCst};

use arrow_array::{
    Array, ArrayRef, Int64Array, RecordBatch, StringArray, cast::AsArray, types::Int64Type,
};
use arrow_schema::DataType;
use common::*;
use futures::TryStreamExt;
use igloo_core::arrow::ScanOptions;
use object_store::{ObjectStore, ObjectStoreExt, path::Path};
use parquet::arrow::ArrowWriter;

/// Two columns of numbers that do not compress, over several row groups.
fn parquet_file(rows: i64) -> Vec<u8> {
    let noise = |n: i64, k: i64| (n + k).wrapping_mul(0x5851_F42D_4C95_7F2D).rotate_left(17);
    let column =
        |k| Arc::new(Int64Array::from_iter_values((0..rows).map(|n| noise(n, k)))) as ArrayRef;
    let ids = Arc::new(Int64Array::from_iter_values(0..rows)) as ArrayRef;
    let batch = RecordBatch::try_from_iter([
        ("id", ids),
        ("a", column(1)),
        ("b", column(2)),
        ("c", column(3)),
    ])
    .unwrap();
    let properties = parquet::file::properties::WriterProperties::builder()
        .set_max_row_group_row_count(Some(50_000))
        .build();
    let mut bytes = Vec::new();
    let mut writer = ArrowWriter::try_new(&mut bytes, batch.schema(), Some(properties)).unwrap();
    writer.write(&batch).unwrap();
    writer.close().unwrap();
    bytes
}

#[tokio::test]
async fn one_parquet_column_without_the_whole_file() {
    let world = World::new().await;
    let data = parquet_file(200_000);
    let version = Version::new(1, vec![(entry("t.parquet", &data), data)]);
    world.publish(&version);
    let size = version.data[0].len() as u64;
    // A corrupt byte in the middle must not get in the way.
    let key = &version.manifest.files[0].key;
    world
        .first
        .flip(&format!("my%20data/{key}"), version.data[0].len() / 2);

    let client = world.client();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();
    let before = client.transfer().bytes;
    let options = ScanOptions {
        columns: Some(vec!["b".into()]),
        ..Default::default()
    };
    let batches = dataset
        .scan("t.parquet", options)
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    assert_eq!(
        batches.iter().map(RecordBatch::num_rows).sum::<usize>(),
        200_000
    );
    assert!(batches.iter().all(|b| b.num_columns() == 1));
    let first = batches[0].column(0).as_primitive::<Int64Type>().value(0);
    assert_eq!(
        first,
        2_i64.wrapping_mul(0x5851_F42D_4C95_7F2D).rotate_left(17)
    );
    let fetched = client.transfer().bytes - before;
    assert!(
        fetched < size * 6 / 10,
        "fetched {fetched} of {size} bytes for one of four columns"
    );
    assert_eq!(
        client.cache().unwrap().usage().unwrap().public_files,
        2,
        "manifest and outboard"
    );

    let options = ScanOptions {
        columns: Some(vec!["id".into()]),
        limit: Some(60_000),
        batch_size: 1000,
    };
    let batches = dataset
        .scan("t.parquet", options)
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    assert_eq!(
        batches.iter().map(RecordBatch::num_rows).sum::<usize>(),
        60_000
    );
    let options = ScanOptions {
        columns: Some(vec!["nope".into()]),
        ..Default::default()
    };
    assert!(dataset.scan("t.parquet", options).await.is_err());

    // Through the object store, as an engine would.
    let store = dataset.object_store();
    let ranges = [size - 8..size, 0..4, size / 2 - 5..size / 2 + 5];
    let parts = store
        .get_ranges(&Path::from("t.parquet"), &ranges)
        .await
        .unwrap();
    assert_eq!(
        (&parts[0][4..], &parts[1][..]),
        (&b"PAR1"[..], &b"PAR1"[..])
    );
    let middle = version.data[0].len() / 2;
    assert_eq!(parts[2], version.data[0][middle - 5..middle + 5]);
}

#[tokio::test]
async fn text_and_arrow_files() {
    let world = World::new().await;
    let batch = RecordBatch::try_from_iter([
        ("x", Arc::new(Int64Array::from(vec![1, 2, 3])) as ArrayRef),
        (
            "y",
            Arc::new(StringArray::from(vec!["a", "b", "c"])) as ArrayRef,
        ),
    ])
    .unwrap();
    let mut ipc = Vec::new();
    let mut writer = arrow_ipc::writer::FileWriter::try_new(&mut ipc, &batch.schema()).unwrap();
    writer.write(&batch).unwrap();
    writer.finish().unwrap();
    drop(writer);

    let csv = b"zip,flow,day\n01234,5,2026-01-02\n99999,,2026-01-03\n".to_vec();
    let mut csv_entry = entry("a.csv", &csv);
    csv_entry.schema = Some(vec![column("zip", "VARCHAR"), column("flow", "DOUBLE")]);
    let tsv = b"x\ty\n1\ta\n".to_vec();
    let jsonl = b"{\"x\":1,\"y\":\"a\"}\n{\"x\":2}\n".to_vec();
    let text = b"hello".to_vec();
    let version = Version::new(
        1,
        vec![
            (csv_entry, csv),
            (entry("b.tsv", &tsv), tsv),
            (entry("c.jsonl", &jsonl), jsonl),
            (entry("d.arrow", &ipc), ipc),
            (entry("e.txt", &text), text),
        ],
    );
    world.publish(&version);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();

    let table = dataset.to_arrow("a.csv").await.unwrap().remove(0);
    let types: Vec<_> = table
        .schema()
        .fields()
        .iter()
        .map(|f| f.data_type().clone())
        .collect();
    assert_eq!(types, [DataType::Utf8, DataType::Float64, DataType::Date32]);
    assert_eq!(
        table.column(0).as_string::<i32>().value(0),
        "01234",
        "the measured type wins"
    );
    assert!(table.column(1).is_null(1));
    assert_eq!(dataset.to_arrow("b.tsv").await.unwrap()[0].num_columns(), 2);
    assert_eq!(dataset.to_arrow("c.jsonl").await.unwrap()[0].num_rows(), 2);
    assert_eq!(dataset.to_arrow("d.arrow").await.unwrap(), [batch]);
    assert!(dataset.to_arrow("e.txt").await.is_err());

    for path in ["a.csv", "c.jsonl", "d.arrow"] {
        let last = if path == "a.csv" { "flow" } else { "y" };
        let options = ScanOptions {
            columns: Some(vec![last.into()]),
            limit: Some(1),
            ..Default::default()
        };
        let scan = dataset.scan(path, options).await.unwrap();
        assert_eq!(scan.schema().fields().len(), 1, "{path}");
        let batches = scan.collect().await.unwrap();
        assert_eq!((batches.len(), batches[0].num_rows()), (1, 1), "{path}");
        assert_eq!(batches[0].schema().field(0).name(), last);
    }
}

#[tokio::test]
async fn object_store_view() {
    let world = World::new().await;
    let file = |path: &str, size| {
        let data = sample(size);
        (entry(path, &data), data)
    };
    let version = Version::new(
        1,
        vec![
            file("a/x", 100_000),
            file("a/y/z", 5),
            file("b", 6),
            file("e", 0),
        ],
    );
    world.publish(&version);
    let store = world
        .client()
        .resolve("maya.test/usbr")
        .await
        .unwrap()
        .object_store();

    let all: Vec<_> = store.list(None).try_collect().await.unwrap();
    assert_eq!(all.len(), 4);
    let top = store.list_with_delimiter(None).await.unwrap();
    assert_eq!(top.common_prefixes, [Path::from("a")]);
    assert_eq!(top.objects.len(), 2);
    let a = store
        .list_with_delimiter(Some(&Path::from("a")))
        .await
        .unwrap();
    assert_eq!(a.common_prefixes, [Path::from("a/y")]);
    assert_eq!(a.objects[0].location, Path::from("a/x"));

    let x = Path::from("a/x");
    assert_eq!(store.head(&x).await.unwrap().size, 100_000);
    assert_eq!(
        world.first.bytes_sent.load(SeqCst),
        version.bytes.len() as u64,
        "head is free"
    );
    assert_eq!(
        store.get_range(&x, 5..9).await.unwrap(),
        version.data[0][5..9]
    );
    assert_eq!(
        store.get(&x).await.unwrap().bytes().await.unwrap(),
        version.data[0][..]
    );
    assert!(
        store
            .get(&Path::from("e"))
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        store.get(&Path::from("nope")).await,
        Err(object_store::Error::NotFound { .. })
    ));
    assert!(matches!(
        store.put(&x, "new".into()).await,
        Err(object_store::Error::NotSupported { .. })
    ));
    assert!(store.delete(&x).await.is_err());
}
