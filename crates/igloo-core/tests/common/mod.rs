//! A small instance and a bucket, on this computer. Used by the tests of the command line too.
#![allow(dead_code)]

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
    },
};

use axum::{
    body::Body,
    http::{Request, Response},
};
use serde_json::{Value, json};
use url::Url;

pub const TOKEN: &str = "igloo_theowner";
/// In every signed link. Must never be shown.
pub const SIGNATURE: &str = "topsecretsignature";
pub const NOW: &str = "2026-12-24T05:00:00.000Z";
pub const SHARE: &str = "igs_sharesecret";

#[derive(Debug, Clone)]
pub struct Seen {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Seen {
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", String::as_str)
    }
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }
    fn token(&self) -> Option<&str> {
        self.header("authorization").strip_prefix("Bearer ")
    }
}

#[derive(Default)]
pub struct Answer {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    /// Break the connection after this many bytes.
    cut: Option<usize>,
}

fn answer(status: u16, body: Value) -> Answer {
    Answer {
        status,
        headers: vec![("content-type", "application/json".into())],
        body: body.to_string().into(),
        cut: None,
    }
}

fn refuse(status: u16, code: &str, message: &str) -> Answer {
    answer(status, json!({ "error": code, "message": message }))
}

pub async fn serve(handler: impl Fn(Seen) -> Answer + Send + Sync + 'static) -> String {
    let handler = Arc::new(handler);
    let app = axum::Router::new().fallback(move |request: Request<Body>| {
        let handler = handler.clone();
        async move {
            let (parts, body) = request.into_parts();
            let url = Url::parse("http://x").unwrap();
            let url = url.join(&parts.uri.to_string()).unwrap();
            let headers = parts.headers.iter().map(|(name, value)| {
                (
                    name.to_string(),
                    String::from_utf8_lossy(value.as_bytes()).into(),
                )
            });
            let answer = handler(Seen {
                method: parts.method.to_string(),
                path: decode(url.path()),
                query: url.query_pairs().into_owned().collect(),
                headers: headers.collect(),
                body: axum::body::to_bytes(body, 1 << 28).await.unwrap().to_vec(),
            });
            let mut response = Response::builder().status(answer.status);
            for (name, value) in answer.headers {
                response = response.header(name, value);
            }
            let Some(cut) = answer.cut.filter(|cut| *cut < answer.body.len()) else {
                return response.body(Body::from(answer.body)).unwrap();
            };
            let start = bytes::Bytes::from(answer.body[..cut].to_vec());
            let pieces = [Ok(start), Err(std::io::Error::other("cut"))];
            response = response.header("content-length", answer.body.len());
            response
                .body(Body::from_stream(Pieces(pieces.into_iter())))
                .unwrap()
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// Yields between its items, so that the first is sent before the connection breaks.
struct Pieces(std::array::IntoIter<std::io::Result<bytes::Bytes>, 2>);

impl futures::Stream for Pieces {
    type Item = std::io::Result<bytes::Bytes>;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        if self.0.len() == 1 {
            let waker = cx.waker().clone();
            let error = self.0.next();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                waker.wake();
            });
            self.0 = [error.unwrap(), Ok(bytes::Bytes::new())].into_iter();
            return std::task::Poll::Pending;
        }
        std::task::Poll::Ready(self.0.next())
    }
}

fn decode(path: &str) -> String {
    // The query parser decodes, once plus signs are out of its way.
    let query = format!("x={}", path.replace('+', "%2B"));
    let url = Url::parse(&format!("http://x/?{query}")).unwrap();
    url.query_pairs().next().unwrap().1.into_owned()
}

#[derive(Default)]
pub struct Bucket {
    pub url: String,
    pub objects: Mutex<BTreeMap<String, Vec<u8>>>,
    pub seen: Mutex<Vec<Seen>>,
    /// Answer this many requests with 503 first.
    pub hiccups: AtomicUsize,
    /// Refuse this many requests with 403 first, as if their links had run out.
    pub refusals: AtomicUsize,
    /// Break this many downloads off half way.
    pub cuts: AtomicUsize,
    /// Parts of multipart uploads.
    parts: Mutex<BTreeMap<(String, u32), Vec<u8>>>,
}

pub fn etag(bytes: &[u8]) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    bytes.hash(&mut hash);
    format!("\"{:x}\"", hash.finish())
}

fn take(counter: &AtomicUsize) -> bool {
    counter
        .fetch_update(SeqCst, SeqCst, |n| n.checked_sub(1))
        .is_ok()
}

impl Bucket {
    pub fn put(&self, key: &str, bytes: impl Into<Vec<u8>>) {
        self.objects
            .lock()
            .unwrap()
            .insert(key.into(), bytes.into());
    }
    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.objects.lock().unwrap().get(key).cloned()
    }
    pub fn requests(&self) -> usize {
        self.seen.lock().unwrap().len()
    }
    pub fn forget_requests(&self) {
        self.seen.lock().unwrap().clear();
    }

    fn answer(&self, request: Seen) -> Answer {
        self.seen.lock().unwrap().push(request.clone());
        let xml = |status, code: &str| Answer {
            status,
            body: format!("<Error><Code>{code}</Code><X>{SIGNATURE}</X></Error>").into(),
            ..Default::default()
        };
        if !request.header("authorization").is_empty() {
            return xml(400, "TokenSentToTheBucket");
        }
        if request.query.get("X-Amz-Signature").map(String::as_str) != Some(SIGNATURE)
            || take(&self.refusals)
        {
            return xml(403, "AccessDenied");
        }
        if take(&self.hiccups) {
            return xml(503, "SlowDown");
        }
        let key = request.path[1..].to_owned();
        if request.method == "PUT" {
            assert!(request.header("transfer-encoding").is_empty());
            let tag = etag(&request.body);
            match request.query.get("partNumber") {
                Some(n) => {
                    let part = (key, n.parse().unwrap());
                    self.parts.lock().unwrap().insert(part, request.body);
                }
                None => self.put(&key, request.body),
            }
            return Answer {
                status: 200,
                headers: vec![("etag", tag)],
                ..Default::default()
            };
        }
        match self.get(&key) {
            Some(bytes) => self.send(bytes, &request),
            None => xml(404, "NoSuchKey"),
        }
    }

    fn send(&self, bytes: Vec<u8>, request: &Seen) -> Answer {
        let tag = etag(&bytes);
        let size = bytes.len();
        let if_range = request.header("if-range");
        let range = request.header("range").strip_prefix("bytes=");
        let range = range.filter(|_| if_range.is_empty() || if_range == tag);
        let mut headers = vec![("etag", tag)];
        let (status, body) = match range {
            None => (200, bytes),
            Some(range) => {
                let (from, to) = range.split_once('-').unwrap();
                let from: usize = from.parse().unwrap();
                let to = to.parse().map_or(size, |to: usize| (to + 1).min(size));
                headers.push(("content-range", format!("bytes {from}-{}/{size}", to - 1)));
                (206, bytes[from..to].to_vec())
            }
        };
        let cut = (body.len() > 1 && take(&self.cuts)).then_some(body.len() / 2);
        Answer {
            status,
            headers,
            body,
            cut,
        }
    }
}

pub struct Instance {
    pub url: String,
    pub bucket: Arc<Bucket>,
    /// By slug. The files are the bucket's, below `<slug>/`.
    pub datasets: Mutex<BTreeMap<String, Value>>,
    pub seen: Mutex<Vec<Seen>>,
    /// Send the bytes instead of a link.
    pub stream: AtomicBool,
    pub writable: AtomicBool,
    pub part_size: AtomicUsize,
    pub scope: Mutex<String>,
    pub page_size: AtomicUsize,
    /// What polling for a sign-in answers, in order. The last one stays.
    pub device: Mutex<Vec<(u16, Value)>>,
    /// What bucket checks answer, in order. The last one stays.
    pub checks: Mutex<Vec<Value>>,
    pub buckets: Mutex<Vec<Value>>,
    pub shares: Mutex<Vec<Value>>,
    /// Send file requests on to here.
    pub redirect: Mutex<Option<String>>,
}

pub fn fixture(name: &str) -> Value {
    let path = format!(
        "{}/../../spec/fixtures/api/{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

impl Instance {
    /// With the public dataset `flows` and the private one `drafts`.
    pub async fn start() -> Arc<Self> {
        let bucket = Arc::new_cyclic(|_| Bucket::default());
        let shared = bucket.clone();
        let bucket_url = serve(move |request| shared.answer(request)).await;
        bucket.put("flows/2026/may.csv", "site,flow\na,1.5\nb,2\n");
        bucket.put("flows/2026/june.csv", "site,flow\na,3\nc,\n");
        bucket.put("flows/notes.txt", "Measured by hand.\n");
        bucket.put("drafts/a b/zip codes.csv", "zip,n\n01234,1\n");

        let cell = Arc::new(std::sync::OnceLock::<Arc<Self>>::new());
        let shared = cell.clone();
        let url = serve(move |request| shared.get().unwrap().answer(request)).await;
        let instance = Arc::new(Self {
            url,
            bucket,
            datasets: Mutex::default(),
            seen: Mutex::default(),
            stream: AtomicBool::default(),
            writable: AtomicBool::new(true),
            part_size: AtomicUsize::new(0),
            scope: Mutex::new("admin".into()),
            page_size: AtomicUsize::new(1000),
            device: Mutex::new(vec![(
                200,
                json!({ "token": TOKEN, "info": fixture("instance.token") }),
            )]),
            checks: Mutex::new(vec![fixture("check.pass")]),
            buckets: Mutex::new(vec![]),
            shares: Mutex::new(vec![]),
            redirect: Mutex::new(Some(bucket_url)),
        });
        instance.add(
            "flows",
            true,
            json!({ "title": "River flows", "tags": ["water"] }),
        );
        instance.add("drafts", false, json!({}));
        assert!(cell.set(instance.clone()).is_ok());
        instance
    }

    pub fn add(&self, slug: &str, public: bool, more: Value) {
        let mut dataset = json!({
            "slug": slug, "tags": [], "public": public, "createdAt": NOW, "updatedAt": NOW,
        });
        let more = more.as_object().unwrap().clone();
        dataset.as_object_mut().unwrap().extend(more);
        self.datasets.lock().unwrap().insert(slug.into(), dataset);
    }

    /// `127.0.0.1:1234`.
    pub fn host(&self) -> &str {
        self.url.strip_prefix("http://").unwrap()
    }

    pub fn requests(&self, method: &str) -> Vec<Seen> {
        let seen = self.seen.lock().unwrap();
        seen.iter()
            .filter(|r| r.method == method)
            .cloned()
            .collect()
    }

    fn answer(&self, request: Seen) -> Answer {
        self.seen.lock().unwrap().push(request.clone());
        match request.token() {
            Some(TOKEN) | None => {}
            Some(_) => return refuse(401, "InvalidToken", "This token isn't valid."),
        }
        let path: Vec<_> = request.path[1..].split('/').collect();
        match &*path {
            ["api", "v1", rest @ ..] => self.api(&request, rest),
            ["s", SHARE, rest @ ..] => self.file(&request, "drafts", &rest.join("/")),
            [slug, rest @ ..] if self.readable(&request, slug) => {
                self.file(&request, slug, &rest.join("/"))
            }
            _ => refuse(404, "NotFound", "There is nothing here."),
        }
    }

    fn readable(&self, request: &Seen, slug: &str) -> bool {
        let datasets = self.datasets.lock().unwrap();
        let dataset = datasets.get(slug);
        dataset.is_some_and(|d| d["public"] == true || request.token().is_some())
    }

    fn file(&self, request: &Seen, slug: &str, path: &str) -> Answer {
        let key = format!("{slug}/{path}");
        let Some(bytes) = self.bucket.get(&key) else {
            return refuse(404, "NotFound", "There is no such file.");
        };
        if self.stream.load(SeqCst) {
            return self.bucket.send(bytes, request);
        }
        let to = self.redirect.lock().unwrap().clone().unwrap();
        let mut to = Url::parse(&to).unwrap();
        to.path_segments_mut().unwrap().extend(key.split('/'));
        to.set_query(Some(&format!("X-Amz-Signature={SIGNATURE}")));
        Answer {
            status: 302,
            headers: vec![("location", to.into())],
            ..Default::default()
        }
    }

    fn files(&self, slug: &str) -> Vec<Value> {
        let objects = self.bucket.objects.lock().unwrap();
        let start = format!("{slug}/");
        let files = objects.iter().filter_map(|(key, bytes)| {
            let path = key.strip_prefix(&start)?;
            let plain = path.trim_end_matches(".gz");
            let mut file = json!({
                "path": path, "size": bytes.len(), "etag": etag(bytes), "lastModified": NOW,
            });
            let known = ["parquet", "csv", "tsv", "json", "jsonl", "arrow"];
            if let Some(format) = known.iter().find(|f| plain.ends_with(&format!(".{f}"))) {
                file["format"] = json!(format);
            }
            Some(file)
        });
        files.collect()
    }

    fn list(&self, request: &Seen, slug: &str) -> Answer {
        let mut files = self.files(slug);
        let mut answer_body = json!({});
        if let Some(folder) = request.query.get("folder") {
            let mut folders: Vec<String> = vec![];
            files.retain(|file| {
                let Some(rest) = file["path"].as_str().unwrap().strip_prefix(&**folder) else {
                    return false;
                };
                if let Some((sub, _)) = rest.split_once('/') {
                    folders.push(format!("{folder}{sub}/"));
                    return false;
                }
                true
            });
            folders.dedup();
            answer_body["folders"] = json!(folders);
        }
        let from: usize = request
            .query
            .get("cursor")
            .map_or(0, |c| c.parse().unwrap());
        let size = self.page_size.load(SeqCst);
        if files.len() > from + size {
            answer_body["cursor"] = json!((from + size).to_string());
        }
        answer_body["files"] = files.into_iter().skip(from).take(size).collect();
        answer(200, answer_body)
    }

    fn dataset(&self, request: &Seen, slug: &str, rest: &[&str]) -> Answer {
        let method = &*request.method;
        match (method, rest) {
            ("GET", []) => {
                let mut dataset = self.datasets.lock().unwrap()[slug].clone();
                if let Some(readme) = self.bucket.get(&format!("{slug}/README.md")) {
                    dataset["readme"] = json!(String::from_utf8(readme).unwrap());
                    dataset["readmeFrom"] = json!("bucket");
                }
                answer(200, dataset)
            }
            ("GET", ["files"]) => self.list(request, slug),
            ("GET", ["preview"]) => {
                let path = &request.query["path"];
                let Some(bytes) = self.bucket.get(&format!("{slug}/{path}")) else {
                    return refuse(404, "NotFound", "There is no such file.");
                };
                if !path.ends_with(".csv") {
                    return refuse(422, "NotATable", "This file isn't a table.");
                }
                let text = String::from_utf8(bytes).unwrap();
                let mut lines = text.lines().map(|line| line.split(',').collect::<Vec<_>>());
                let columns = lines.next().unwrap().into_iter();
                let columns = columns.map(|name| json!({ "name": name, "type": "VARCHAR" }));
                let rows: usize = request.query["rows"].parse().unwrap();
                answer(
                    200,
                    json!({ "path": path, "format": "csv", "sampled": true,
                            "columns": columns.collect::<Vec<_>>(),
                            "rows": lines.take(rows).collect::<Vec<_>>() }),
                )
            }
            ("PATCH", []) => {
                let mut datasets = self.datasets.lock().unwrap();
                let mut dataset = datasets.remove(slug).unwrap();
                for (name, value) in request.json().as_object().unwrap() {
                    if value.is_null() {
                        dataset.as_object_mut().unwrap().remove(name);
                    } else {
                        dataset[name] = value.clone();
                    }
                }
                let slug = dataset["slug"].as_str().unwrap().to_owned();
                datasets.insert(slug, dataset.clone());
                answer(200, dataset)
            }
            ("DELETE", []) => {
                self.datasets.lock().unwrap().remove(slug);
                answer(200, json!({}))
            }
            ("GET", ["shares"]) => answer(200, json!({ "shares": *self.shares.lock().unwrap() })),
            ("POST", ["shares"]) => {
                let new = request.json();
                let mut share = json!({ "id": "sh_1", "createdAt": NOW, "expiresAt": NOW });
                for key in ["name", "path"] {
                    if !new[key].is_null() {
                        share[key] = new[key].clone();
                    }
                }
                self.shares.lock().unwrap().push(share.clone());
                answer(
                    201,
                    json!({ "share": share, "url": format!("{}/s/{SHARE}", self.url) }),
                )
            }
            ("POST", ["uploads"]) => self.uploads(request, slug),
            ("POST", ["uploads", "complete"]) => {
                let done = request.json();
                let key = format!("{slug}/{}", done["path"].as_str().unwrap());
                let mut whole = vec![];
                for part in done["parts"].as_array().unwrap() {
                    let n = part["n"].as_u64().unwrap() as u32;
                    let part_bytes = self.bucket.parts.lock().unwrap()[&(key.clone(), n)].clone();
                    assert_eq!(part["etag"], etag(&part_bytes));
                    whole.extend(part_bytes);
                }
                self.bucket.put(&key, whole);
                answer(200, json!({}))
            }
            _ => refuse(404, "NotFound", "There is no such route."),
        }
    }

    fn uploads(&self, request: &Seen, slug: &str) -> Answer {
        if !self.writable.load(SeqCst) {
            return refuse(409, "ReadOnly", "This bucket is connected read-only.");
        }
        let wanted = request.json();
        let part_size = self.part_size.load(SeqCst);
        let mut uploads = vec![];
        for file in wanted["files"].as_array().unwrap() {
            let path = file["path"].as_str().unwrap();
            let key = format!("{slug}/{path}");
            if self.bucket.get(&key).is_some() && wanted["overwrite"] != true {
                return refuse(409, "FileExists", &format!("{path} exists already."));
            }
            let mut url = Url::parse(self.redirect.lock().unwrap().as_ref().unwrap()).unwrap();
            url.path_segments_mut().unwrap().extend(key.split('/'));
            url.set_query(Some(&format!("X-Amz-Signature={SIGNATURE}")));
            let size = file["size"].as_u64().unwrap() as usize;
            uploads.push(if part_size > 0 && size > part_size {
                let parts = (1..=size.div_ceil(part_size))
                    .map(|n| json!({ "n": n, "url": format!("{url}&partNumber={n}") }));
                json!({ "path": path, "multipart": {
                    "id": "up", "partSize": part_size, "parts": parts.collect::<Vec<_>>() } })
            } else {
                json!({ "path": path, "url": url.as_str() })
            });
        }
        answer(200, json!({ "uploads": uploads, "expiresAt": NOW }))
    }

    fn api(&self, request: &Seen, path: &[&str]) -> Answer {
        let next = |answers: &Mutex<Vec<Value>>| {
            let mut answers = answers.lock().unwrap();
            if answers.len() > 1 {
                answers.remove(0)
            } else {
                answers[0].clone()
            }
        };
        let method = &*request.method;
        match (method, path) {
            ("GET", []) => {
                let you = match request.token() {
                    Some(_) => json!({ "kind": "token", "name": "test", "datasets": ["*"],
                                       "scope": *self.scope.lock().unwrap() }),
                    None => json!({ "kind": "anyone" }),
                };
                answer(
                    200,
                    json!({ "igloo": 1, "version": "0.3.0", "name": "Test", "you": you }),
                )
            }
            ("POST", ["auth", "device"]) => answer(
                200,
                json!({ "deviceCode": "dev_secret", "userCode": "WXYZ-2345", "expiresIn": 600,
                        "interval": 0, "url": format!("{}/connect?code=WXYZ-2345", self.url) }),
            ),
            ("POST", ["auth", "device", "token"]) => {
                assert_eq!(request.json()["deviceCode"], "dev_secret");
                let mut answers = self.device.lock().unwrap();
                let (status, body) = if answers.len() > 1 {
                    answers.remove(0)
                } else {
                    answers[0].clone()
                };
                answer(status, body)
            }
            ("GET", ["datasets"]) => {
                let q = request.query.get("q").map_or("", String::as_str);
                let datasets = self.datasets.lock().unwrap();
                let found = datasets.iter().filter(|(slug, dataset)| {
                    slug.contains(q) && (dataset["public"] == true || request.token().is_some())
                });
                let found: Vec<_> = found.map(|(_, dataset)| dataset).collect();
                answer(200, json!({ "datasets": found }))
            }
            (_, ["shares", SHARE, rest @ ..]) if method == "GET" => {
                self.dataset(request, "drafts", rest)
            }
            (_, ["datasets", slug, rest @ ..]) => {
                if !self.readable(request, slug) {
                    return refuse(404, "NotFound", "There is no such dataset.");
                }
                if method != "GET" && request.token().is_none() {
                    return refuse(401, "SignInNeeded", "Sign in to do this.");
                }
                self.dataset(request, slug, rest)
            }
            _ if request.token().is_none() => refuse(401, "SignInNeeded", "Sign in to do this."),
            ("POST", ["datasets"]) => {
                let new = request.json();
                let slug = new["slug"].as_str().unwrap();
                if self.datasets.lock().unwrap().contains_key(slug) {
                    return refuse(409, "NameTaken", "There is a dataset with this name.");
                }
                self.add(slug, new["public"] == true, new.clone());
                answer(201, self.datasets.lock().unwrap()[slug].clone())
            }
            ("DELETE", ["shares", id]) => {
                self.shares
                    .lock()
                    .unwrap()
                    .retain(|share| share["id"] != *id);
                answer(200, json!({}))
            }
            ("GET", ["buckets"]) => {
                answer(200, json!({ "buckets": *self.buckets.lock().unwrap() }))
            }
            ("POST", ["buckets", "check"] | ["buckets", _, "check"]) => {
                answer(200, next(&self.checks))
            }
            ("POST", ["buckets"]) => {
                let new = request.json();
                let mut saved = fixture("buckets")["buckets"][0].clone();
                for key in ["name", "provider", "endpoint", "region", "bucket"] {
                    saved[key] = new[key].clone();
                }
                self.buckets.lock().unwrap().push(saved.clone());
                answer(201, saved)
            }
            ("DELETE", ["buckets", _]) => {
                if request.query.get("datasets").map(String::as_str) != Some("forget") {
                    return refuse(409, "InUse", "2 datasets use this bucket.");
                }
                answer(200, json!({}))
            }
            ("GET", ["buckets", _, "objects"]) => answer(
                200,
                json!({
                "folders": fixture("objects")["folders"], "files": fixture("objects")["files"] }),
            ),
            ("GET", ["buckets", _, "suggestions"]) => answer(200, fixture("suggestions")),
            _ => refuse(404, "NotFound", "There is no such route."),
        }
    }
}
