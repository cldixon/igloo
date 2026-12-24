//! The types of `api` against the JSON that both sides test with.

mod common;

use common::fixture;
use igloo_core::api::*;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

/// Reads it, and writes the very same thing.
fn round_trip<T: Serialize + DeserializeOwned>(value: Value) {
    let read: T = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(read).unwrap(), value);
}

#[test]
fn reads_and_writes_every_fixture() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spec/fixtures/api");
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert!(!names.is_empty());
    for name in names {
        let name = name.strip_suffix(".json").unwrap();
        let value = fixture(name);
        let list = |key: &str| value[key].clone();
        match name {
            "buckets" => round_trip::<Vec<Bucket>>(list("buckets")),
            "check.fail" | "check.pass" => round_trip::<CheckResult>(value),
            "dataset" | "dataset.minimal" => round_trip::<DatasetDetail>(value),
            "datasets" => round_trip::<Vec<Dataset>>(list("datasets")),
            "device" => {
                let start: DeviceStart = serde_json::from_value(value).unwrap();
                assert_eq!((start.interval, &*start.user_code), (2, "WXYZ-2345"));
            }
            // Told apart by its status.
            "device.pending" => {}
            "device.token" => {
                let token: DeviceToken = serde_json::from_value(value).unwrap();
                let You::Token { scope, .. } = token.info.you else {
                    panic!()
                };
                assert_eq!((&*token.token, scope), ("igloo_abc", Scope::Admin));
            }
            "error" => {
                let error: ErrorBody = serde_json::from_value(value).unwrap();
                assert_eq!(error.error, "NotAllowed");
                assert!(error.hint.is_some());
            }
            "files" | "files.folder" => round_trip::<FileList>(value),
            "instance.anyone" | "instance.token" => round_trip::<InstanceInfo>(value),
            "objects" => round_trip::<BucketObjects>(value),
            "preview" | "preview.parquet" => round_trip::<Preview>(value),
            "share.created" => round_trip::<CreatedShare>(value),
            "shares" => round_trip::<Vec<Share>>(list("shares")),
            "suggestions" => round_trip::<Suggestions>(value),
            "uploads" => {
                let uploads: UploadsResponse = serde_json::from_value(value).unwrap();
                assert!(uploads.uploads[0].url.is_some());
                assert_eq!(
                    uploads.uploads[1].multipart.as_ref().unwrap().parts.len(),
                    2
                );
            }
            "uploads.request" => {
                let file = |path: &str, size| UploadFile {
                    path: path.into(),
                    size,
                };
                let request = RequestUploads {
                    files: vec![file("2026/june.csv", 10), file("big.parquet", 100_000_000)],
                    overwrite: false,
                };
                assert_eq!(serde_json::to_value(request).unwrap(), value);
            }
            "uploads.complete.request" => {
                let part = |n, etag: &str| Part {
                    n,
                    etag: etag.into(),
                };
                let request = CompleteUpload {
                    path: "big.parquet".into(),
                    id: "upload-1".into(),
                    parts: vec![part(1, "\"a\""), part(2, "\"b\"")],
                };
                assert_eq!(serde_json::to_value(request).unwrap(), value);
            }
            other => panic!("nothing here reads {other}.json"),
        }
    }
}
