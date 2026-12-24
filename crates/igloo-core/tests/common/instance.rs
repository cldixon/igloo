//! An instance: its tool API and its gate, over one bucket.

use std::collections::BTreeMap;

use igloo_core::record::{DatasetRecord, READER_SCOPE};

use super::*;

pub const TOKEN: &str = "igloo_pat_test";
/// The bucket's name, and the folder in it that is the location root.
pub const BUCKET: &str = "data";
pub const ROOT: &str = "data/igloo-root/";

pub struct Published {
    pub private: bool,
    pub record: Value,
    /// Oldest first.
    pub versions: Vec<VersionRecord>,
    pub members: BTreeMap<String, Option<String>>,
}

pub struct Instance {
    pub url: String,
    pub store: Arc<Store>,
    pub store_url: String,
    network: Arc<Network>,
    pub datasets: Mutex<BTreeMap<String, Published>>,
    pub actions: Mutex<Vec<&'static str>>,
    pub read_only: AtomicBool,
    pub uploads_off: AtomicBool,
    /// Refuse uploads as if other bytes were in their place.
    pub key_taken: AtomicBool,
    /// The sha256 given with each object that was to be uploaded.
    pub checksums: Mutex<Vec<Option<String>>>,
    /// Answer 429 to this many requests, with this `retry-after`.
    pub limited: Mutex<(usize, &'static str)>,
    /// From before `versions`, `metadata`, `locations` and `whoami.root`.
    pub old: AtomicBool,
    /// Say in `whoami` where the bucket is.
    pub root: Mutex<Option<Value>>,
    /// Objects from this size on are uploaded in parts of this size.
    pub part_size: AtomicU64,
    /// Someone else publishes first, this many times.
    pub rivals: AtomicUsize,
    /// Publish, then break the connection, this many times.
    pub lost_answers: AtomicUsize,
    count: AtomicUsize,
    used_tokens: Mutex<HashSet<String>>,
    /// Method and path of every request.
    pub log: Mutex<Vec<String>>,
}

fn refuse(status: u16, code: &str, message: &str) -> Answer {
    answer(
        status,
        json!({ "error": code, "message": message }).to_string(),
    )
}

fn ok(value: Value) -> Answer {
    answer(200, value.to_string())
}

impl Instance {
    pub async fn start(network: Arc<Network>) -> Arc<Self> {
        let (store, store_url) = Store::start().await;
        *store.signatures.lock().unwrap() = Some(HashSet::new());
        let own = Arc::new(Mutex::new(None::<Arc<Self>>));
        let shared = own.clone();
        let url = serve(move |request| {
            let instance = shared.lock().unwrap().clone().unwrap();
            instance.answer(request)
        })
        .await;
        let instance = Arc::new(Self {
            url,
            store,
            store_url,
            network,
            datasets: Default::default(),
            actions: Mutex::new(vec!["publish", "share", "read"]),
            read_only: Default::default(),
            uploads_off: Default::default(),
            key_taken: Default::default(),
            limited: Default::default(),
            checksums: Default::default(),
            old: Default::default(),
            root: Default::default(),
            part_size: AtomicU64::new(64 << 20),
            rivals: Default::default(),
            lost_answers: Default::default(),
            count: Default::default(),
            used_tokens: Default::default(),
            log: Default::default(),
        });
        *own.lock().unwrap() = Some(instance.clone());
        let host = instance.url.strip_prefix("http://").unwrap();
        instance.network.put_record(
            INSTANCE_COLLECTION,
            host,
            json!({ "$type": INSTANCE_COLLECTION, "url": instance.url, "name": "Maya's data",
                    "createdAt": "2026-12-23T18:12:00Z" }),
        );
        instance
    }

    pub fn log(&self) -> Vec<String> {
        std::mem::take(&mut self.log.lock().unwrap())
    }

    pub fn versions(&self, dataset: &str) -> usize {
        let datasets = self.datasets.lock().unwrap();
        datasets
            .get(dataset)
            .map_or(0, |dataset| dataset.versions.len())
    }

    fn answer(&self, request: Incoming) -> Answer {
        let path = request.path.strip_prefix("igloo/v1/").unwrap_or_default();
        self.log
            .lock()
            .unwrap()
            .push(format!("{} {path}", request.method));
        let (left, after) = &mut *self.limited.lock().unwrap();
        if *left > 0 {
            *left -= 1;
            let (status, _, body) = refuse(429, "RateLimited", "Too many requests.");
            return (status, vec![("retry-after", after.to_string())], body);
        }
        let parts: Vec<_> = path.split('/').collect();
        match (request.method.as_str(), parts.as_slice()) {
            ("POST", ["links"]) => return self.links(&request.json()),
            ("GET", ["datasets", owner, dataset]) => {
                let datasets = self.datasets.lock().unwrap();
                return match datasets.get(*dataset) {
                    Some(found) if *owner == OWNER && !found.private => {
                        let versions: Vec<_> = found.versions.iter().rev().collect();
                        ok(json!({ "dataset": found.record, "versions": versions }))
                    }
                    _ => refuse(404, "NotFound", "no"),
                };
            }
            ("GET", ["manifests", _, dataset, reference]) => {
                let public = self
                    .datasets
                    .lock()
                    .unwrap()
                    .get(*dataset)
                    .is_some_and(|d| !d.private);
                let hash = reference.strip_prefix("sha256:").unwrap().parse().unwrap();
                return match self.object(&manifest_key(&hash)) {
                    Some(bytes) if public => answer(200, bytes),
                    _ => refuse(404, "NotFound", "no"),
                };
            }
            _ => {}
        }

        if request.header("authorization") != format!("Bearer {TOKEN}") {
            return refuse(401, "Unauthorized", "this token is not valid");
        }
        let any_of: &[&str] = match parts[0] {
            "whoami" => &["publish", "share", "read"],
            "members" => &["share"],
            "datasets" => &["read"],
            "versions" => &["read", "publish"],
            _ => &["publish"],
        };
        let actions = self.actions.lock().unwrap().clone();
        if !actions.iter().any(|action| any_of.contains(action)) {
            return refuse(403, "Forbidden", "this token may not do that");
        }
        if self.old.load(SeqCst) && matches!(path, "versions" | "metadata" | "locations") {
            return answer(404, r#"{"error":"NotFound"}"#);
        }
        match (request.method.as_str(), path) {
            ("GET", "whoami") => {
                let mut who = json!({
                    "owner": OWNER, "handle": HANDLE,
                    "token": { "name": "laptop", "datasets": ["*"], "actions": actions },
                    "readOnly": self.read_only.load(SeqCst),
                    "locations": [{ "type": "gate", "url": self.url }],
                });
                if let Some(root) = &*self.root.lock().unwrap() {
                    who["root"] = root.clone();
                }
                ok(who)
            }
            ("GET", "versions") => {
                let datasets = self.datasets.lock().unwrap();
                match datasets.get(&request.query["dataset"]) {
                    Some(found) => {
                        let versions: Vec<_> = found.versions.iter().rev().collect();
                        ok(json!({ "versions": versions, "private": found.private }))
                    }
                    None => refuse(404, "NotFound", "There is no such dataset"),
                }
            }
            ("POST", "metadata") => {
                let body = request.json();
                self.edit(&body, |record| {
                    for (name, value) in body["meta"].as_object().unwrap() {
                        record[name] = value.clone();
                    }
                    let record = record.as_object_mut().unwrap();
                    record.retain(|_, value| value != "" && value != &json!([]));
                })
            }
            ("POST", "locations") => {
                let body = request.json();
                self.edit(&body, |record| {
                    let locations = record["locations"].as_array_mut().unwrap();
                    if let Some(remove) = body["remove"].as_array() {
                        locations.retain(|location| !remove.contains(&location["url"]));
                    }
                    locations.extend(body["add"].as_array().cloned().unwrap_or_default());
                })
            }
            ("GET", "next-version") => ok(self.next_version(&request.query["dataset"])),
            ("GET", "datasets") => {
                let datasets = self.datasets.lock().unwrap();
                let datasets = datasets.values();
                let datasets: Vec<_> = datasets
                    .map(|d| json!({ "dataset": d.record, "private": d.private }))
                    .collect();
                ok(json!({ "datasets": datasets }))
            }
            ("POST", "uploads") => self.uploads(&request.json()),
            ("POST", "uploads/complete") => {
                let body = request.json();
                let (key, id) = (body["key"].as_str().unwrap(), body["id"].as_str().unwrap());
                let sent = self.store.uploads.lock().unwrap()[id].len();
                assert_eq!(body["parts"].as_array().unwrap().len(), sent);
                self.store.finish_upload(&format!("{ROOT}{key}"), id);
                ok(json!({ "key": key }))
            }
            ("POST", "publish") => self.publish(request.json()),
            ("GET", "members") => self.members(&request.query["dataset"], &json!({})),
            ("POST", "members") => {
                let body = request.json();
                self.members(body["dataset"].as_str().unwrap(), &body)
            }
            _ => refuse(404, "NotFound", "no such route"),
        }
    }

    fn object(&self, key: &str) -> Option<Vec<u8>> {
        let objects = self.store.objects.lock().unwrap();
        objects.get(&format!("{ROOT}{key}")).cloned()
    }

    fn edit(&self, body: &Value, change: impl FnOnce(&mut Value)) -> Answer {
        let mut datasets = self.datasets.lock().unwrap();
        let slug = body["dataset"].as_str().unwrap();
        let Some(found) = datasets.get_mut(slug) else {
            return refuse(404, "NotFound", "There is no such dataset");
        };
        change(&mut found.record);
        DatasetRecord::parse(found.record.clone(), None).unwrap();
        if !found.private {
            self.network
                .put_record(DATASET_COLLECTION, slug, found.record.clone());
        }
        ok(json!({ "dataset": found.record, "private": found.private }))
    }

    fn next_version(&self, dataset: &str) -> Value {
        let datasets = self.datasets.lock().unwrap();
        match datasets.get(dataset).and_then(|d| d.versions.last()) {
            Some(last) => json!({ "version": last.version + 1,
                                  "previous": { "manifest": last.manifest } }),
            None => json!({ "version": 1 }),
        }
    }

    fn link(&self, key: &str) -> String {
        let signature = format!("s{}", self.count.fetch_add(1, SeqCst));
        let mut signatures = self.store.signatures.lock().unwrap();
        signatures.as_mut().unwrap().insert(signature.clone());
        format!("{}/{ROOT}{key}?sig={signature}", self.store_url)
    }

    fn uploads(&self, body: &Value) -> Answer {
        if self.read_only.load(SeqCst) {
            return refuse(409, "ReadOnly", "the bucket is read-only");
        }
        if self.uploads_off.load(SeqCst) {
            return refuse(403, "UploadsOff", "this server takes no uploads");
        }
        if self.key_taken.load(SeqCst) {
            return refuse(
                409,
                "KeyTaken",
                "The bucket already has something else at a/b",
            );
        }
        let part_size = self.part_size.load(SeqCst);
        let objects = body["objects"].as_array().unwrap().iter().map(|object| {
            let hash = |name: &str| object[name].as_str().unwrap().to_owned();
            let size = object["size"].as_u64().unwrap();
            let key = match object["kind"].as_str().unwrap() {
                "blob" => blob_key(&hash("sha256").parse().unwrap()),
                "outboard" => outboard_key(&hash("blake3").parse().unwrap()),
                _ => manifest_key(&hash("sha256").parse().unwrap()),
            };
            if self
                .object(&key)
                .is_some_and(|bytes| bytes.len() as u64 == size)
            {
                return json!({ "key": key, "exists": true });
            }
            if object["kind"] == "blob" && size > part_size {
                let id = format!("m{}", self.count.fetch_add(1, SeqCst));
                self.store
                    .uploads
                    .lock()
                    .unwrap()
                    .insert(id.clone(), BTreeMap::new());
                let parts = (1..=size.div_ceil(part_size)).map(|n| {
                    let url = format!("{}&uploadId={id}&partNumber={n}", self.link(&key));
                    json!({ "n": n, "url": url })
                });
                let parts: Vec<_> = parts.collect();
                return json!({ "key": key, "exists": false,
                               "upload": { "id": id, "partSize": part_size, "parts": parts } });
            }
            let sum = object["sha256"].as_str().map(str::to_owned);
            self.checksums.lock().unwrap().push(sum);
            let (mut url, mut headers) = (self.link(&key), json!({}));
            if let Some(sum) = object["sha256"].as_str() {
                url += &format!("&checksum={sum}");
                headers["x-amz-checksum-sha256"] = sum.into();
            }
            json!({ "key": key, "exists": false, "url": url, "headers": headers })
        });
        ok(json!({ "objects": objects.collect::<Vec<_>>() }))
    }

    fn publish(&self, body: Value) -> Answer {
        let slug = body["dataset"].as_str().unwrap();
        let hash: Sha256 = body["manifest"]["sha256"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        let Some(bytes) = self.object(&manifest_key(&hash)) else {
            return refuse(400, "InvalidManifest", "the manifest is not in the bucket");
        };
        let manifest = Manifest::parse_verified(&bytes, hash, None).unwrap();
        for file in &manifest.files {
            let there = self
                .object(&file.key)
                .is_some_and(|b| b.len() as u64 == file.size);
            assert!(there, "{} is not in the bucket", file.key);
            if let Some(outboard) = &file.outboard {
                assert!(
                    self.object(&outboard.key).is_some(),
                    "{} has no outboard",
                    file.path
                );
            }
        }
        let rival = self
            .rivals
            .fetch_update(SeqCst, SeqCst, |n| n.checked_sub(1));
        if rival.is_ok() {
            // The same files again, by someone who was faster.
            let next = self.next_version(slug)["version"].as_u64().unwrap();
            let manifest = Manifest {
                version: next,
                ..manifest.clone()
            };
            self.add(
                &manifest,
                json!({ "dataset": slug, "private": body["private"], "note": "rival" }),
            );
        }
        let expected = self.next_version(slug)["version"].as_u64().unwrap();
        if manifest.version != expected {
            let error = json!({ "error": "VersionConflict", "message": "someone was faster",
                                "expected": expected });
            return answer(409, error.to_string());
        }
        self.add(&manifest, body.clone());
        let lost = self
            .lost_answers
            .fetch_update(SeqCst, SeqCst, |n| n.checked_sub(1));
        if lost.is_ok() {
            return refuse(502, "BadGateway", "");
        }
        ok(json!({
            "name": format!("{HANDLE}/{slug}"),
            "pinned": format!("{OWNER}/{slug}@sha256:{hash}"),
            "version": manifest.version,
            "uri": format!("at://{OWNER}/{DATASET_COLLECTION}/{slug}"),
        }))
    }

    /// What publishing does once everything is checked.
    fn add(&self, manifest: &Manifest, body: Value) {
        let slug = manifest.dataset.to_string();
        let bytes = manifest.to_bytes().unwrap();
        let reference = manifest_ref(&bytes);
        let key = format!("{ROOT}{}", manifest_key(&reference.sha256));
        self.store.put(&key, &bytes);
        let note = body["note"].as_str().map(String::from);
        let version = VersionRecord::for_manifest(manifest, reference, note);
        let mut datasets = self.datasets.lock().unwrap();
        let dataset = datasets.entry(slug.clone()).or_insert_with(|| Published {
            private: body["private"] == true,
            record: json!({
                "$type": DATASET_COLLECTION, "name": slug,
                "locations": [{ "type": "gate", "url": self.url }],
                "createdAt": manifest.created_at,
            }),
            versions: Vec::new(),
            members: BTreeMap::new(),
        });
        assert_eq!(
            dataset.private,
            body["private"] == true,
            "visibility is fixed"
        );
        if let Some(meta) = body["meta"].as_object() {
            for (name, value) in meta {
                dataset.record[name] = value.clone();
            }
        }
        dataset.record["latest"] = json!({ "version": manifest.version, "manifest": reference,
                                           "createdAt": manifest.created_at });
        DatasetRecord::parse(dataset.record.clone(), None).unwrap();
        if !dataset.private {
            self.network
                .put_record(VERSION_COLLECTION, &version.rkey(), json!(version));
            self.network
                .put_record(DATASET_COLLECTION, &slug, dataset.record.clone());
        }
        dataset.versions.push(version);
    }

    fn members(&self, dataset: &str, change: &Value) -> Answer {
        let mut datasets = self.datasets.lock().unwrap();
        let Some(found) = datasets.get_mut(dataset).filter(|found| found.private) else {
            return refuse(404, "NotFound", "there is no private dataset of that name");
        };
        let people = |list: &str| {
            let list = change[list].as_array().cloned().unwrap_or_default();
            list.into_iter()
                .map(|person| match person.as_str().unwrap() {
                    READER_HANDLE | READER => (READER.to_string(), Some(READER_HANDLE.to_string())),
                    other => (other.to_string(), None),
                })
        };
        found.members.extend(people("add"));
        for (did, _) in people("remove") {
            found.members.remove(&did);
        }
        let members = found.members.iter().map(|(did, handle)| match handle {
            Some(handle) => json!({ "did": did, "handle": handle }),
            None => json!({ "did": did }),
        });
        let mut body = json!({ "members": members.collect::<Vec<_>>() });
        if change["dataset"].is_string() {
            body["limits"] = json!({ "linkSeconds": 300, "recordSeconds": 7200 });
        }
        ok(body)
    }

    fn links(&self, body: &Value) -> Answer {
        let refused = || refuse(404, "NotFound", "");
        let slug = body["dataset"].as_str().unwrap();
        let datasets = self.datasets.lock().unwrap();
        let Some(found) = datasets.get(slug).filter(|_| body["owner"] == OWNER) else {
            return refused();
        };
        if found.private {
            let token = body["delegationToken"].as_str().unwrap_or_default();
            let (who, space) = token.split_once(" for ").unwrap_or_default();
            let who = who.split('#').next().unwrap();
            let new = self.used_tokens.lock().unwrap().insert(token.into());
            let right = space == format!("at:space/{OWNER}/{DATASET_COLLECTION}/{slug}");
            if !new || !right || !found.members.contains_key(who) {
                return refused();
            }
        }
        let version = found.versions.iter().rev().find(|version| {
            let hash = version.manifest.sha256.to_string();
            body["manifest"].as_str().is_none_or(|asked| asked == hash)
                && body["version"]
                    .as_u64()
                    .is_none_or(|asked| asked == version.version)
        });
        let Some(version) = version else {
            return refused();
        };
        let key = manifest_key(&version.manifest.sha256);
        let manifest = Manifest::parse(&self.object(&key).unwrap()).unwrap();
        let asked = body["files"].as_array();
        let files = manifest.files.iter();
        let files = files.filter(|f| asked.is_none_or(|asked| asked.contains(&json!(f.path))));
        let files = files.map(|f| {
            let mut file = json!({ "path": f.path, "sha256": f.sha256, "size": f.size,
                                   "url": self.link(&f.key) });
            if let (Some(outboard), Some(true)) = (&f.outboard, body["outboards"].as_bool()) {
                file["outboardUrl"] = self.link(&outboard.key).into();
            }
            file
        });
        let expires = chrono::Utc::now() + chrono::Duration::seconds(300);
        ok(json!({
            "expiresAt": expires.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "dataset": found.record,
            "version": version,
            "manifest": { "sha256": version.manifest.sha256, "size": version.manifest.size,
                          "url": self.link(&key) },
            "files": files.collect::<Vec<_>>(),
        }))
    }
}

/// The scope is part of the contract with every PDS.
#[test]
fn reader_scope() {
    assert!(READER_SCOPE.contains(DATASET_COLLECTION));
}
