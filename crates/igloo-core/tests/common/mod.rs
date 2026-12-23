//! A tiny AT Protocol network and object stores, all on localhost.
#![allow(dead_code)]

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    body::Body,
    http::{Request, Response, StatusCode},
};
use igloo_core::{
    Client, ClientBuilder, Did, FileEntry, Format, IdentityConfig, Manifest, RetryPolicy, Session,
    hash::{Sha256, hash_reader},
    manifest::{Column, OutboardRef, blob_key, manifest_key, manifest_ref, outboard_key},
    record::{
        DATASET_COLLECTION, INSTANCE_COLLECTION, ManifestRef, Record, SpaceId, VERSION_COLLECTION,
        VersionRecord,
    },
};
use serde_json::{Value, json};

pub const OWNER: &str = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
pub const READER: &str = "did:plc:readerreaderreaderreader";
pub const HANDLE: &str = "maya.test";

pub struct Incoming {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub accept: String,
    pub range: Option<(u64, u64)>,
    pub body: Vec<u8>,
}

pub type Answer = (u16, Vec<(&'static str, String)>, Vec<u8>);

pub fn answer(status: u16, body: impl Into<Vec<u8>>) -> Answer {
    (status, vec![], body.into())
}

pub async fn serve(handler: impl Fn(Incoming) -> Answer + Send + Sync + 'static) -> String {
    let handler = Arc::new(handler);
    let app = axum::Router::new().fallback(move |request: Request<Body>| {
        let handler = handler.clone();
        async move {
            let (parts, body) = request.into_parts();
            let url = reqwest_url(&parts.uri.to_string());
            let range = parts.headers.get("range").map(|v| {
                let (a, b) = v.to_str().unwrap()[6..].split_once('-').unwrap();
                (a.parse().unwrap(), b.parse().unwrap())
            });
            let (status, headers, body) = handler(Incoming {
                method: parts.method.to_string(),
                path: url.path()[1..].to_string(),
                query: url.query_pairs().into_owned().collect(),
                accept: parts
                    .headers
                    .get("accept")
                    .map_or(String::new(), |v| v.to_str().unwrap().into()),
                range,
                body: axum::body::to_bytes(body, 1 << 20).await.unwrap().to_vec(),
            });
            let mut response = Response::builder().status(StatusCode::from_u16(status).unwrap());
            for (name, value) in headers {
                response = response.header(name, value);
            }
            response.body(Body::from(body)).unwrap()
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

fn reqwest_url(path: &str) -> url::Url {
    url::Url::parse("http://x").unwrap().join(path).unwrap()
}

/// A public bucket. With `signed`, objects need a `?sig=` that is in the set.
#[derive(Default)]
pub struct Store {
    pub objects: Mutex<HashMap<String, Vec<u8>>>,
    pub signatures: Mutex<Option<HashSet<String>>>,
    /// Answer this many requests with 503 first.
    pub hiccups: AtomicUsize,
    pub down: AtomicBool,
    pub no_ranges: AtomicBool,
    pub data_requests: AtomicUsize,
    pub bytes_sent: AtomicU64,
}

impl Store {
    pub async fn start() -> (Arc<Store>, String) {
        let store = Arc::new(Store::default());
        let shared = store.clone();
        (store, serve(move |request| shared.answer(request)).await)
    }

    fn answer(&self, request: Incoming) -> Answer {
        self.data_requests.fetch_add(1, SeqCst);
        if self.down.load(SeqCst)
            || self
                .hiccups
                .fetch_update(SeqCst, SeqCst, |n| n.checked_sub(1))
                .is_ok()
        {
            return answer(503, "down");
        }
        if let Some(signatures) = &*self.signatures.lock().unwrap()
            && !request
                .query
                .get("sig")
                .is_some_and(|sig| signatures.contains(sig))
        {
            return answer(403, "<Error><Code>AccessDenied</Code></Error>");
        }
        let objects = self.objects.lock().unwrap();
        let Some(object) = objects.get(&request.path) else {
            return answer(404, "");
        };
        let (status, headers, body) = match request.range {
            Some((start, end)) if !self.no_ranges.load(SeqCst) => {
                let end = (end as usize + 1).min(object.len());
                let header = format!("bytes {start}-{}/{}", end - 1, object.len());
                (
                    206,
                    vec![("content-range", header)],
                    object[start as usize..end].to_vec(),
                )
            }
            _ => (200, vec![], object.clone()),
        };
        self.bytes_sent.fetch_add(body.len() as u64, SeqCst);
        (status, headers, body)
    }

    pub fn put(&self, key: &str, bytes: &[u8]) {
        self.objects
            .lock()
            .unwrap()
            .insert(key.into(), bytes.into());
    }

    pub fn flip(&self, key: &str, at: usize) {
        self.objects.lock().unwrap().get_mut(key).unwrap()[at] ^= 1;
    }

    pub fn requests(&self) -> usize {
        self.data_requests.load(SeqCst)
    }
}

/// PLC directory and PDS in one server.
#[derive(Default)]
pub struct Network {
    /// `collection/rkey` to value.
    pub records: Mutex<HashMap<String, Value>>,
    pub claimed_handle: Mutex<String>,
}

impl Network {
    pub async fn start() -> (Arc<Network>, String) {
        let network = Arc::new(Network::default());
        *network.claimed_handle.lock().unwrap() = HANDLE.into();
        let shared = network.clone();
        let origin = Arc::new(Mutex::new(String::new()));
        let own = origin.clone();
        let url = serve(move |request| shared.answer(request, &own.lock().unwrap())).await;
        *origin.lock().unwrap() = url.clone();
        (network, url)
    }

    fn answer(&self, request: Incoming, origin: &str) -> Answer {
        let json = |value: Value| answer(200, value.to_string());
        let query = |name: &str| request.query.get(name).cloned().unwrap_or_default();
        match request.path.as_str() {
            OWNER => json(json!({
                "id": OWNER,
                "alsoKnownAs": [format!("at://{}", self.claimed_handle.lock().unwrap())],
                "service": [{ "id": "#atproto_pds", "type": "AtprotoPersonalDataServer",
                              "serviceEndpoint": origin }],
            })),
            "xrpc/com.atproto.identity.resolveHandle" if query("handle") == HANDLE => {
                json(json!({ "did": OWNER }))
            }
            "xrpc/com.atproto.repo.getRecord" if query("repo") == OWNER => {
                let key = format!("{}/{}", query("collection"), query("rkey"));
                match self.records.lock().unwrap().get(&key) {
                    Some(value) => json(json!({
                        "uri": format!("at://{OWNER}/{key}"), "cid": "bafy", "value": value
                    })),
                    None => answer(400, r#"{"error":"RecordNotFound","message":"no"}"#),
                }
            }
            // One record per page, to exercise the cursor.
            "xrpc/com.atproto.repo.listRecords" => {
                let records = self.records.lock().unwrap();
                let prefix = format!("{}/", query("collection"));
                let mut keys: Vec<_> = records.keys().filter(|k| k.starts_with(&prefix)).collect();
                keys.sort();
                let at: usize = query("cursor").parse().unwrap_or(0);
                let page: Vec<_> = keys
                    .get(at)
                    .map(|k| json!({ "uri": format!("at://{OWNER}/{k}"), "value": records[*k] }))
                    .into_iter()
                    .collect();
                let mut body = json!({ "records": page });
                if at + 1 < keys.len() {
                    body["cursor"] = (at + 1).to_string().into();
                }
                json(body)
            }
            _ => answer(404, r#"{"error":"NotFound"}"#),
        }
    }

    pub fn put_record(&self, collection: &str, rkey: &str, value: Value) {
        self.records
            .lock()
            .unwrap()
            .insert(format!("{collection}/{rkey}"), value);
    }
}

pub fn entry(path: &str, data: &[u8]) -> FileEntry {
    let hashes = hash_reader(data, data.len() as u64).unwrap();
    FileEntry {
        path: path.into(),
        key: blob_key(&hashes.sha256),
        size: hashes.size,
        sha256: hashes.sha256,
        blake3: Some(hashes.blake3),
        outboard: (!hashes.outboard.is_empty()).then(|| OutboardRef {
            key: outboard_key(&hashes.blake3),
            size: hashes.outboard.len() as u64,
        }),
        format: Format::from_path(path),
        rows: None,
        schema: None,
    }
}

pub fn column(name: &str, column_type: &str) -> Column {
    Column {
        name: name.into(),
        column_type: column_type.into(),
    }
}

/// A version as its publisher would make it.
pub struct Version {
    pub manifest: Manifest,
    pub bytes: Vec<u8>,
    pub reference: ManifestRef,
    pub record: VersionRecord,
    pub data: Vec<Vec<u8>>,
}

impl Version {
    pub fn new(number: u64, files: Vec<(FileEntry, Vec<u8>)>) -> Self {
        let (entries, data): (Vec<_>, Vec<_>) = files.into_iter().unzip();
        let manifest = Manifest {
            igloo: 1,
            owner: OWNER.parse().unwrap(),
            dataset: "usbr".parse().unwrap(),
            version: number,
            created_at: "2026-12-23T18:12:00Z".parse().unwrap(),
            files: entries,
        };
        let bytes = manifest.to_bytes().unwrap();
        let reference = manifest_ref(&bytes);
        let record = VersionRecord::for_manifest(&manifest, reference, Some("note".into()));
        record.validate().unwrap();
        Self {
            manifest,
            bytes,
            reference,
            record,
            data,
        }
    }

    pub fn upload(&self, store: &Store, root: &str) {
        store.put(
            &format!("{root}{}", manifest_key(&self.reference.sha256)),
            &self.bytes,
        );
        for (file, data) in self.manifest.files.iter().zip(&self.data) {
            store.put(&format!("{root}{}", file.key), data);
            if let Some(outboard) = &file.outboard {
                let hashes = hash_reader(&data[..], data.len() as u64).unwrap();
                store.put(&format!("{root}{}", outboard.key), &hashes.outboard);
            }
        }
    }

    pub fn dataset_record(&self, locations: Value) -> Value {
        json!({
            "$type": DATASET_COLLECTION, "name": "usbr", "locations": locations,
            "latest": { "version": self.record.version, "manifest": self.reference,
                        "createdAt": "2026-12-23T18:12:00Z" },
            "createdAt": "2026-10-02T18:12:00Z",
        })
    }

    pub fn publish(&self, network: &Network, locations: Value) {
        let rkey = self.record.rkey();
        network.put_record(VERSION_COLLECTION, &rkey, json!(self.record));
        network.put_record(DATASET_COLLECTION, "usbr", self.dataset_record(locations));
    }
}

/// Everything a test needs: a network, two public locations and a cache directory.
pub struct World {
    pub network: Arc<Network>,
    pub network_url: String,
    pub first: Arc<Store>,
    pub second: Arc<Store>,
    pub locations: Value,
    pub dir: tempfile::TempDir,
}

impl World {
    pub async fn new() -> Self {
        let (network, network_url) = Network::start().await;
        let (first, first_url) = Store::start().await;
        let (second, second_url) = Store::start().await;
        // One root with a path and a trailing slash, one bare.
        let locations = json!([
            { "type": "https", "url": format!("{first_url}/my%20data/") },
            { "type": "https", "url": second_url },
        ]);
        let dir = tempfile::tempdir().unwrap();
        Self {
            network,
            network_url,
            first,
            second,
            locations,
            dir,
        }
    }

    pub fn publish(&self, version: &Version) {
        version.upload(&self.first, "my%20data/");
        version.upload(&self.second, "");
        version.publish(&self.network, self.locations.clone());
    }

    pub fn builder(&self) -> ClientBuilder {
        Client::builder()
            .identity(IdentityConfig {
                plc_url: self.network_url.clone(),
                doh_url: "http://127.0.0.1:1/".into(),
                handle_resolver: Some(self.network_url.clone()),
            })
            .allow_loopback(true)
            .cache_dir(self.dir.path().join("cache"))
            .retry(RetryPolicy {
                attempts: 3,
                base_delay: Duration::from_millis(5),
            })
    }

    pub fn client(&self) -> Client {
        self.builder().build().unwrap()
    }

    pub fn requests(&self) -> usize {
        self.first.requests() + self.second.requests()
    }
}

/// An instance's gate for one dataset, handing out links into a signed store.
pub struct Gate {
    pub url: String,
    pub store: Arc<Store>,
    pub used_tokens: Mutex<HashSet<String>>,
    pub members: Mutex<HashSet<String>>,
    pub private: bool,
    pub link_seconds: AtomicU64,
    pub asked: AtomicUsize,
    /// The most files answered for "*".
    pub most_files: AtomicUsize,
}

impl Gate {
    pub async fn start(private: bool, version: Arc<Version>) -> Arc<Gate> {
        let (store, store_url) = Store::start().await;
        *store.signatures.lock().unwrap() = Some(HashSet::new());
        version.upload(&store, "");
        let gate = Arc::new(Mutex::new(None::<Arc<Gate>>));
        let own = gate.clone();
        let url = serve(move |request| {
            let gate = own.lock().unwrap().clone().unwrap();
            gate.answer(request, &version, &store_url)
        })
        .await;
        let built = Arc::new(Gate {
            url,
            store,
            used_tokens: Default::default(),
            members: Mutex::new([READER.to_string()].into()),
            private,
            link_seconds: AtomicU64::new(300),
            asked: Default::default(),
            most_files: AtomicUsize::new(10_000),
        });
        *gate.lock().unwrap() = Some(built.clone());
        built
    }

    fn answer(&self, request: Incoming, version: &Version, store_url: &str) -> Answer {
        let refused = || answer(404, r#"{"error":"NotFound"}"#);
        let count = self.asked.fetch_add(1, SeqCst);
        if request.path != "igloo/v1/links" || request.method != "POST" {
            return refused();
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        if self.private {
            // Tokens are `<did>#<n> for <space>` and work once.
            let token = body["delegationToken"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let (who, space) = token.split_once(" for ").unwrap_or_default();
            let who = who.split('#').next().unwrap();
            let expected = format!("at:space/{OWNER}/{DATASET_COLLECTION}/usbr");
            if !self.used_tokens.lock().unwrap().insert(token.clone())
                || space != expected
                || !self.members.lock().unwrap().contains(who)
            {
                return refused();
            }
        }
        let asked = body["manifest"].as_str();
        if body["owner"] != OWNER
            || body["dataset"] != "usbr"
            || asked.is_some_and(|m| m != version.reference.sha256.to_string())
            || body["version"]
                .as_u64()
                .is_some_and(|n| n != version.record.version)
        {
            return refused();
        }
        let signature = format!("s{count}");
        self.store
            .signatures
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .insert(signature.clone());
        let link = |key: &str| format!("{store_url}/{key}?sig={signature}");
        let all = body["files"] == "*";
        let most = if all {
            self.most_files.load(SeqCst)
        } else {
            usize::MAX
        };
        let files: Vec<_> = version
            .manifest
            .files
            .iter()
            .filter(|f| all || body["files"].as_array().unwrap().contains(&json!(f.path)))
            .take(most)
            .map(|f| {
                let mut file = json!({ "path": f.path, "sha256": f.sha256, "size": f.size,
                                       "url": link(&f.key) });
                if let (Some(outboard), Some(true)) = (&f.outboard, body["outboards"].as_bool()) {
                    file["outboardUrl"] = link(&outboard.key).into();
                }
                file
            })
            .collect();
        let seconds = self.link_seconds.load(SeqCst) as i64;
        let expires = chrono::Utc::now() + chrono::Duration::seconds(seconds);
        let locations = json!([{ "type": "gate", "url": self.url }]);
        let mut body = json!({
            "expiresAt": expires.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "dataset": version.dataset_record(locations),
            "version": version.record,
            "manifest": { "sha256": version.reference.sha256, "size": version.reference.size,
                          "url": link(&manifest_key(&version.reference.sha256)) },
            "files": files,
        });
        if all && version.manifest.files.len() > most {
            body["truncated"] = true.into();
        }
        answer(200, body.to_string())
    }

    pub fn publish_instance(&self, network: &Network) {
        let host = self.url.strip_prefix("http://").unwrap();
        network.put_record(
            INSTANCE_COLLECTION,
            host,
            json!({ "$type": INSTANCE_COLLECTION, "url": self.url, "name": "Maya's data",
                    "createdAt": "2026-12-23T18:12:00Z" }),
        );
    }
}

/// A signed-in reader whose PDS hands out numbered tokens.
pub struct FakeSession {
    did: Did,
    issued: AtomicUsize,
}

impl FakeSession {
    pub fn new(did: &str) -> Arc<Self> {
        Arc::new(Self {
            did: did.parse().unwrap(),
            issued: AtomicUsize::new(0),
        })
    }
}

#[async_trait]
impl Session for FakeSession {
    fn did(&self) -> &Did {
        &self.did
    }
    async fn delegation_token(&self, space: &SpaceId) -> igloo_core::Result<String> {
        Ok(format!(
            "{}#{} for {space}",
            self.did,
            self.issued.fetch_add(1, SeqCst)
        ))
    }
}

/// The documented fixture formula, see `spec/fixtures/hashing/README.md`.
pub fn sample(size: u64) -> Vec<u8> {
    (0..size)
        .map(|i| (i * 31 + (i >> 8) * 17 + (i >> 16) * 101) as u8)
        .collect()
}

pub fn sha256(data: &[u8]) -> Sha256 {
    Sha256::of(data)
}
