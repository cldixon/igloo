//! Resolving and reading datasets against a local network: a PLC directory, a PDS, object stores
//! and a gate. No main site exists in any of these tests.

mod common;

use std::{sync::Arc, sync::atomic::Ordering::SeqCst};

use common::*;
use igloo_core::{
    Error, ProblemKind, ReadOptions,
    cache::Cache,
    identity::{HttpAtProto, resolve_handle},
    manifest::manifest_key,
    record::{DATASET_COLLECTION, VERSION_COLLECTION},
};
use serde_json::json;

const MIB: u64 = 1024 * 1024;

fn file(path: &str, size: u64) -> (igloo_core::FileEntry, Vec<u8>) {
    let data = sample(size);
    (entry(path, &data), data)
}

#[tokio::test]
async fn loads_by_handle() {
    let world = World::new().await;
    let version = Version::new(
        3,
        vec![
            file("2026/a b#1.bin", 200_000),
            file("empty", 0),
            file("small.txt", 10),
        ],
    );
    world.publish(&version);
    let client = world.client();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();

    assert_eq!(dataset.handle().unwrap().as_str(), HANDLE);
    assert_eq!(
        dataset.version().note.as_deref(),
        Some("note"),
        "from the version record"
    );
    let pinned = format!("{OWNER}/usbr@sha256:{}", version.reference.sha256);
    assert_eq!(dataset.pinned().to_string(), pinned);
    assert!(!dataset.is_private());
    assert_eq!(dataset.files().len(), 3);

    let data = &version.data[0];
    let file = dataset.open("2026/a b#1.bin").unwrap();
    assert_eq!(
        file.read_range(70_000..140_001).await.unwrap(),
        data[70_000..140_001]
    );
    assert_eq!(file.read_range(5..5).await.unwrap(), data[5..5]);
    assert!(matches!(
        file.read_range(0..200_001).await,
        Err(Error::InvalidRange { .. })
    ));
    assert_eq!(file.read().await.unwrap(), data[..]);
    assert!(
        dataset
            .open("empty")
            .unwrap()
            .read()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(dataset.open("nope"), Err(Error::FileNotFound(_))));

    let out = world.dir.path().join("out");
    let written = dataset.fetch_all(&out).await.unwrap();
    assert_eq!(written[0], out.join("2026").join("a b#1.bin"));
    for (path, data) in written.iter().zip(&version.data) {
        assert_eq!(&std::fs::read(path).unwrap(), data);
    }
    // Only finished files are left, and a changed one is put right.
    assert_eq!(std::fs::read_dir(&out).unwrap().count(), 3);
    std::fs::write(&written[2], "changed!!!").unwrap();
    dataset.fetch_all(&out).await.unwrap();
    assert_eq!(std::fs::read(&written[2]).unwrap(), version.data[2]);

    assert!(dataset.problems().is_empty());
    assert_eq!(world.second.requests(), 0, "the first location is enough");
    assert!(client.transfer().bytes > 200_000);
    // The pinned name and the DID lead to the same bytes.
    assert_eq!(
        client.resolve(&pinned).await.unwrap().pinned().to_string(),
        pinned
    );
}

#[tokio::test]
async fn a_cache_hit_avoids_the_network() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", 300_000)]);
    world.publish(&version);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    dataset.open("a.bin").unwrap().read().await.unwrap();

    let before = world.requests();
    let client = world.client();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();
    let file = dataset.open("a.bin").unwrap();
    assert_eq!(
        file.read_range(1..100_000).await.unwrap(),
        version.data[0][1..100_000]
    );
    file.download_to(world.dir.path().join("copy"))
        .await
        .unwrap();
    assert_eq!(
        world.requests(),
        before,
        "neither manifest nor file was fetched again"
    );

    // An open file survives clearing the cache; a new one is fetched again.
    client.cache().unwrap().clear_all().unwrap();
    assert_eq!(file.read().await.unwrap(), version.data[0][..]);
    assert_eq!(world.requests(), before);
    dataset.open("a.bin").unwrap().read().await.unwrap();
    assert!(world.requests() > before);
}

#[tokio::test]
async fn survives_a_location_that_is_down() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", 300_000)]);
    world.publish(&version);
    world.first.down.store(true, SeqCst);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    let file = dataset.open("a.bin").unwrap();
    assert_eq!(file.read_range(0..10).await.unwrap(), version.data[0][..10]);
    assert_eq!(file.read().await.unwrap(), version.data[0][..]);
    assert_eq!(
        world.first.requests(),
        3,
        "tried three times for the manifest, then last"
    );
    assert_eq!(dataset.problems()[0].kind, ProblemKind::Unavailable);

    // Nothing listening at all.
    let mut locations = world.locations.clone();
    locations[0]["url"] = "http://127.0.0.1:1/gone".into();
    version.publish(&world.network, locations);
    let client = world.builder().without_cache().build().unwrap();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();
    assert_eq!(
        dataset.open("a.bin").unwrap().read().await.unwrap(),
        version.data[0][..]
    );

    world.second.down.store(true, SeqCst);
    let error = client.resolve("maya.test/usbr").await.unwrap_err();
    let Error::AllLocationsFailed { problems, .. } = error else {
        panic!("{error}")
    };
    assert_eq!(problems.len(), 2);
}

#[tokio::test]
async fn retries_hiccups() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", 100)]);
    world.publish(&version);
    world.first.hiccups.store(2, SeqCst);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    assert!(dataset.problems().is_empty());
    assert_eq!(world.second.requests(), 0);
}

#[tokio::test]
async fn a_corrupt_byte_in_a_partial_read_fails_over() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", MIB), file("b.bin", MIB)]);
    world.publish(&version);
    let key = format!("my%20data/{}", version.manifest.files[0].key);
    world.first.flip(&key, 500_000);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    let file = dataset.open("a.bin").unwrap();

    // Elsewhere in the file the first location is still fine.
    assert_eq!(file.read_range(0..10).await.unwrap(), version.data[0][..10]);
    assert_eq!(world.second.requests(), 0);
    // The corrupt byte is not even in the range asked for, only in the same group.
    let range = 510_000..510_010;
    let expected = &version.data[0][510_000..510_010];
    assert_eq!(file.read_range(range.clone()).await.unwrap(), expected);
    assert_eq!(world.second.requests(), 1);
    let problems = dataset.problems();
    assert_eq!(problems.len(), 1);
    assert_eq!(
        (problems[0].kind, problems[0].what.as_str()),
        (ProblemKind::Corrupt, "a.bin")
    );
    assert!(problems[0].location.ends_with("/my%20data/"));

    // From now on the other location goes first.
    let before = world.first.requests();
    file.read_range(0..10).await.unwrap();
    assert_eq!(world.first.requests(), before);

    // With both corrupt, there is an error and no data.
    world.second.flip(&version.manifest.files[0].key, 500_001);
    let error = file.read_range(range).await.unwrap_err();
    assert!(matches!(error, Error::AllLocationsFailed { .. }), "{error}");
}

#[tokio::test]
async fn corrupt_manifests_outboards_and_whole_files_fail_over() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", MIB), file("b.bin", 100)]);
    world.publish(&version);
    let files = &version.manifest.files;
    world.first.flip(
        &format!("my%20data/{}", manifest_key(&version.reference.sha256)),
        30,
    );
    world.first.flip(
        &format!("my%20data/{}", files[0].outboard.as_ref().unwrap().key),
        100,
    );
    world.first.flip(&format!("my%20data/{}", files[1].key), 0);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    assert_eq!(dataset.problems().len(), 1);
    // The second is now preferred, so break it to come back to the first one's bad objects.
    world.second.objects.lock().unwrap().clear();
    let part = dataset
        .open("a.bin")
        .unwrap()
        .read_range(0..10)
        .await
        .unwrap();
    assert_eq!(
        part,
        version.data[0][..10],
        "without an outboard, the whole file is checked"
    );
    let error = dataset.open("b.bin").unwrap().read().await.unwrap_err();
    assert!(matches!(error, Error::AllLocationsFailed { .. }), "{error}");
    let out = world.dir.path().join("b.bin");
    assert!(
        dataset
            .open("b.bin")
            .unwrap()
            .download_to(&out)
            .await
            .is_err()
    );
    assert!(!out.exists());
}

#[tokio::test]
async fn partial_reads_without_an_outboard() {
    let world = World::new().await;
    let (mut plain, data) = file("a.bin", 300_000);
    (plain.blake3, plain.outboard) = (None, None);
    let version = Version::new(1, vec![(plain, data)]);
    world.publish(&version);
    let data = &version.data[0];

    let client = world.builder().without_cache().build().unwrap();
    let file = client
        .resolve("maya.test/usbr")
        .await
        .unwrap()
        .open("a.bin")
        .unwrap();
    assert_eq!(file.read_range(5..9).await.unwrap(), data[5..9]);
    let before = world.requests();
    file.read_range(100_000..200_000).await.unwrap();
    assert_eq!(
        world.requests(),
        before,
        "the whole file is fetched once and kept"
    );

    let small = world
        .builder()
        .without_cache()
        .whole_file_limit(299_999)
        .build()
        .unwrap();
    let dataset = small.resolve("maya.test/usbr").await.unwrap();
    let error = dataset
        .open("a.bin")
        .unwrap()
        .read_range(5..9)
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::PartialReadUnavailable { limit: 299_999, .. }),
        "{error}"
    );
    let unverified = dataset
        .open_with("a.bin", ReadOptions { unverified: true })
        .unwrap();
    let before = client.transfer().bytes;
    assert_eq!(unverified.read_range(5..9).await.unwrap(), data[5..9]);
    assert_eq!(client.transfer().bytes, before);
    // A whole read is verified whatever the options and the limit.
    assert_eq!(unverified.read().await.unwrap(), data[..]);
}

#[tokio::test]
async fn large_files_download_in_pieces() {
    let world = World::new().await;
    let (mut plain, data) = file("plain.bin", 17 * MIB + 5);
    (plain.blake3, plain.outboard) = (None, None);
    let version = Version::new(1, vec![file("a.bin", 18 * MIB + 1), (plain, data)]);
    world.publish(&version);
    world.first.flip(
        &format!("my%20data/{}", version.manifest.files[0].key),
        9_000_000,
    );
    world.first.flip(
        &format!("my%20data/{}", version.manifest.files[1].key),
        9_000_000,
    );
    let client = world.builder().cache_downloads(false).build().unwrap();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();
    let out = world.dir.path().join("out");
    dataset
        .open("a.bin")
        .unwrap()
        .download_to(out.join("a"))
        .await
        .unwrap();
    // Only the corrupt piece (and what was asked after it) came from the second location.
    assert!(world.second.bytes_sent.load(SeqCst) < 18 * MIB);
    dataset.fetch_all(&out).await.unwrap();
    assert_eq!(std::fs::read(out.join("a")).unwrap(), version.data[0]);
    assert_eq!(
        std::fs::read(out.join("plain.bin")).unwrap(),
        version.data[1]
    );
    let usage = client.cache().unwrap().usage().unwrap();
    assert!(
        usage.public_bytes < MIB,
        "only the manifest and outboard are kept: {usage:?}"
    );

    // Servers without range support still work, through whole downloads.
    world.first.no_ranges.store(true, SeqCst);
    world.second.no_ranges.store(true, SeqCst);
    let client = world.builder().without_cache().build().unwrap();
    let dataset = client.resolve("maya.test/usbr").await.unwrap();
    for (index, path) in ["a.bin", "plain.bin"].into_iter().enumerate() {
        let file = dataset.open(path).unwrap();
        assert_eq!(
            file.read_range(100..200).await.unwrap(),
            version.data[index][100..200]
        );
    }
}

#[tokio::test]
async fn versions_and_refs() {
    let world = World::new().await;
    let one = Version::new(1, vec![file("a.bin", 10)]);
    let two = Version::new(2, vec![file("a.bin", 20)]);
    world.publish(&one);
    world.publish(&two);
    let client = world.client();
    let size = async |name: &str| client.resolve(name).await.map(|d| d.files()[0].size);
    assert_eq!(size("maya.test/usbr@latest").await.unwrap(), 20);
    assert_eq!(size("maya.test/usbr@1").await.unwrap(), 10);
    let pinned = format!("{OWNER}/usbr@sha256:{}", one.reference.sha256);
    assert_eq!(size(&pinned).await.unwrap(), 10);
    assert!(matches!(
        size("maya.test/usbr@3").await,
        Err(Error::VersionNotFound { .. })
    ));
    let missing = size("maya.test/other").await.unwrap_err();
    assert_eq!(
        missing.to_string(),
        "maya.test/other: not found, or you do not have access"
    );

    // A record that calls version 1 the latest version 5 is caught.
    let mut record = one.dataset_record(world.locations.clone());
    record["latest"]["version"] = 5.into();
    world
        .network
        .put_record(DATASET_COLLECTION, "usbr", record.clone());
    assert!(matches!(
        size("maya.test/usbr").await,
        Err(Error::InvalidManifest(_))
    ));
    // So is a manifest of another owner's dataset.
    let mut other = one.manifest.clone();
    other.owner = READER.parse().unwrap();
    let bytes = other.to_bytes().unwrap();
    let hash = sha256(&bytes);
    world.second.put(&manifest_key(&hash), &bytes);
    let stolen = size(&format!("maya.test/usbr@sha256:{hash}")).await;
    assert!(matches!(stolen, Err(Error::InvalidManifest(_))));
    record.as_object_mut().unwrap().remove("latest");
    world.network.put_record(DATASET_COLLECTION, "usbr", record);
    assert!(matches!(
        size("maya.test/usbr").await,
        Err(Error::NoVersions(_))
    ));
}

#[tokio::test]
async fn a_missing_version_record_does_not_block_latest() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", 10)]);
    world.publish(&version);
    world
        .network
        .records
        .lock()
        .unwrap()
        .remove(&format!("{VERSION_COLLECTION}/usbr:1"));
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    assert_eq!((dataset.version().files, dataset.version().bytes), (1, 10));
}

#[tokio::test]
async fn a_handle_must_be_claimed_back() {
    let world = World::new().await;
    world.publish(&Version::new(1, vec![file("a.bin", 10)]));
    *world.network.claimed_handle.lock().unwrap() = "someone-else.test".into();
    let error = world.client().resolve("maya.test/usbr").await.unwrap_err();
    assert!(matches!(error, Error::HandleMismatch { .. }), "{error}");
    let error = world
        .client()
        .resolve("nobody.test/usbr")
        .await
        .unwrap_err();
    assert!(matches!(error, Error::HandleNotFound(_)), "{error}");
    assert!(
        world
            .client()
            .resolve(&format!("{OWNER}/usbr"))
            .await
            .is_ok()
    );
    let error = world
        .client()
        .resolve("did:plc:nobodynobodynobodynobody/usbr")
        .await
        .unwrap_err();
    assert!(matches!(error, Error::DidNotFound(_)), "{error}");
}

#[tokio::test]
async fn handles_resolve_through_dns() {
    let world = World::new().await;
    let doh = serve(|request| {
        assert_eq!(request.query["name"], "_atproto.maya.example.com");
        // Cloudflare answers in binary without this.
        assert_eq!(request.accept, "application/dns-json");
        let cname = json!({ "type": 5, "data": "elsewhere." });
        let txt =
            json!({ "type": 16, "data": format!("\"did={}\" \"{}\"", &OWNER[..10], &OWNER[10..]) });
        answer(
            200,
            json!({ "Status": 0, "Answer": [cname, txt] }).to_string(),
        )
    })
    .await;
    *world.network.claimed_handle.lock().unwrap() = "maya.example.com".into();
    let config = igloo_core::IdentityConfig {
        plc_url: world.network_url.clone(),
        doh_url: doh,
        handle_resolver: None,
    };
    let atproto = HttpAtProto::new(&config, Default::default()).unwrap();
    let handle = "maya.example.com".parse().unwrap();
    // The PLC directory and resolver were chosen by the user, so they may be local.
    let (did, _) = resolve_handle(&atproto, &handle).await.unwrap();
    assert_eq!(did.as_str(), OWNER);
}

#[tokio::test]
async fn public_dataset_through_a_gate() {
    let world = World::new().await;
    let version = Arc::new(Version::new(
        1,
        vec![file("a.bin", MIB), file("b.bin", 100)],
    ));
    let gate = Gate::start(false, version.clone()).await;
    version.publish(&world.network, json!([{ "type": "gate", "url": gate.url }]));
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    let a = dataset.open("a.bin").unwrap();
    a.read_range(0..10).await.unwrap();
    let asked = gate.asked.load(SeqCst);
    a.read_range(500_000..500_010).await.unwrap();
    assert_eq!(
        gate.asked.load(SeqCst),
        asked,
        "a link is reused until it expires"
    );

    // A link the store no longer accepts is replaced.
    gate.store
        .signatures
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .clear();
    a.read_range(900_000..900_010).await.unwrap();
    assert_eq!(gate.asked.load(SeqCst), asked + 1);
    assert!(dataset.problems().is_empty());

    let before = gate.asked.load(SeqCst);
    dataset
        .fetch_all(world.dir.path().join("out"))
        .await
        .unwrap();
    assert_eq!(
        gate.asked.load(SeqCst),
        before + 1,
        "one request for all links"
    );

    // When there are more files than one answer holds, the rest are asked for by path.
    gate.most_files.store(1, SeqCst);
    let before = gate.asked.load(SeqCst);
    let dataset = world.client().resolve("maya.test/usbr").await.unwrap();
    let out = world.dir.path().join("out2");
    dataset.fetch_all(&out).await.unwrap();
    assert_eq!(std::fs::read(out.join("b.bin")).unwrap(), version.data[1]);
    assert_eq!(gate.asked.load(SeqCst), before + 2);

    // A gate that refuses is reported as a location without the file.
    let mut record = version.dataset_record(json!([{ "type": "gate", "url": gate.url }]));
    record["name"] = "other".into();
    world
        .network
        .put_record(DATASET_COLLECTION, "other", record);
    let error = world.client().resolve("maya.test/other").await.unwrap_err();
    assert!(!error.to_string().contains("sig="), "{error}");
}

#[tokio::test]
async fn private_dataset() {
    let world = World::new().await;
    let version = Arc::new(Version::new(
        2,
        vec![file("a.bin", MIB), file("b.bin", 100)],
    ));
    // An instance without the dataset comes first and refuses.
    let unrelated = Gate::start(true, version.clone()).await;
    unrelated.members.lock().unwrap().clear();
    unrelated.publish_instance(&world.network);
    let gate = Gate::start(true, version.clone()).await;
    gate.publish_instance(&world.network);
    // Links that expire at once, to show that each new one comes with a fresh token.
    gate.link_seconds.store(0, SeqCst);

    let name = "maya.test/usbr";
    let refused = "maya.test/usbr: not found, or you do not have access";
    let anonymous = world.client();
    assert_eq!(
        anonymous.resolve(name).await.unwrap_err().to_string(),
        refused
    );
    assert_eq!(
        gate.asked.load(SeqCst),
        0,
        "nothing to ask without an account"
    );

    let client = world
        .builder()
        .session(FakeSession::new(READER))
        .build()
        .unwrap();
    let dataset = client.resolve(name).await.unwrap();
    assert!(dataset.is_private());
    assert_eq!(dataset.version().version, 2);
    let a = dataset.open("a.bin").unwrap();
    assert_eq!(
        a.read_range(500_000..500_010).await.unwrap(),
        version.data[0][500_000..500_010]
    );
    dataset.open("b.bin").unwrap().read().await.unwrap();
    assert!(client.resolve("maya.test/usbr@2").await.is_ok());
    let pinned = dataset.pinned().to_string();
    assert!(client.resolve(&pinned).await.is_ok());
    assert_eq!(
        client
            .resolve("maya.test/usbr@1")
            .await
            .unwrap_err()
            .to_string(),
        refused
    );

    // Kept apart, and cleared by one call.
    let cache = Cache::new(world.dir.path().join("cache"));
    let usage = cache.usage().unwrap();
    assert_eq!(
        (usage.public_files, usage.private_files),
        (0, 4),
        "manifest, outboard, b.bin, list of private datasets"
    );
    let index = igloo_core::index::PrivateIndex::of(&cache).list();
    assert_eq!(index.len(), 1);
    assert_eq!(index[0].name, name);
    cache.clear_private().unwrap();
    assert_eq!(cache.usage().unwrap().private_files, 0);
    let versions = client.versions(&dataset, 10).await.unwrap();
    assert_eq!(versions.len(), 1, "the gate has only version 2");

    // Someone else, and then a removed member, look just like a missing dataset.
    let stranger = world
        .builder()
        .session(FakeSession::new(OWNER))
        .build()
        .unwrap();
    assert_eq!(
        stranger.resolve(name).await.unwrap_err().to_string(),
        refused
    );
    gate.members.lock().unwrap().clear();
    assert_eq!(client.resolve(name).await.unwrap_err().to_string(), refused);
}

#[tokio::test]
async fn records_cannot_point_at_this_computer() {
    let world = World::new().await;
    let version = Version::new(1, vec![file("a.bin", 10)]);
    world.publish(&version);
    let client = world.builder().allow_loopback(false).build().unwrap();
    // The PDS address in the DID document is a stranger's too.
    let error = client.resolve("maya.test/usbr").await.unwrap_err();
    assert!(error.to_string().contains("IGLOO_ALLOW_LOOPBACK=1"));
    assert_eq!(world.requests(), 0);

    // With a PDS elsewhere, the locations themselves are skipped.
    struct Remote(HttpAtProto);
    #[async_trait::async_trait]
    impl igloo_core::AtProto for Remote {
        async fn handle_to_did(
            &self,
            handle: &igloo_core::Handle,
        ) -> igloo_core::Result<igloo_core::Did> {
            self.0.handle_to_did(handle).await
        }
        async fn did_document(
            &self,
            did: &igloo_core::Did,
        ) -> igloo_core::Result<igloo_core::identity::DidDocument> {
            self.0.did_document(did).await
        }
        async fn get_record(
            &self,
            _: &url::Url,
            _: &igloo_core::Did,
            collection: &str,
            _: &str,
        ) -> igloo_core::Result<Option<igloo_core::identity::RecordEntry>> {
            let version = Version::new(1, vec![file("a.bin", 10)]);
            let locations = json!([{ "type": "https", "url": "http://127.0.0.1:1/x" },
                                   { "type": "gate", "url": "http://localhost:1" }]);
            Ok((collection == DATASET_COLLECTION).then(|| {
                serde_json::from_value(
                    json!({ "uri": "at://x/y/usbr", "value": version.dataset_record(locations) }),
                )
                .unwrap()
            }))
        }
        async fn list_records(
            &self,
            _: &url::Url,
            _: &igloo_core::Did,
            _: &str,
        ) -> igloo_core::Result<Vec<igloo_core::identity::RecordEntry>> {
            Ok(vec![])
        }
    }
    let config = igloo_core::IdentityConfig {
        plc_url: world.network_url.clone(),
        doh_url: "http://127.0.0.1:1/".into(),
        handle_resolver: Some(world.network_url.clone()),
    };
    let atproto = Remote(HttpAtProto::new(&config, Default::default()).unwrap());
    let client = world
        .builder()
        .allow_loopback(false)
        .atproto(Arc::new(atproto))
        .build()
        .unwrap();
    let Err(Error::AllLocationsFailed { problems, .. }) = client.resolve("maya.test/usbr").await
    else {
        panic!("expected every location to be skipped")
    };
    assert_eq!(problems.len(), 2);
    assert!(problems[0].message.contains("IGLOO_ALLOW_LOOPBACK=1"));
}

/// Tools spawn this work on multi-threaded runtimes.
#[test]
fn futures_are_send() {
    fn is_send<T: Send>(_: T) {}
    async fn everything(client: igloo_core::Client) -> igloo_core::Result<()> {
        let dataset = client.resolve("a.b/c").await?;
        dataset.fetch_all("x").await?;
        let file = dataset.open("x")?;
        file.read().await?;
        file.read_ranges(&[0..1, 2..3]).await?;
        file.download_to("x").await
    }
    is_send(everything(
        igloo_core::Client::builder()
            .without_cache()
            .build()
            .unwrap(),
    ));
}
