//! Talking to instances.

use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use url::Url;

use crate::{
    api::{self, *},
    dataset::Dataset,
    error::{Error, Result},
    http::{Http, parse},
    name::{Address, Kind, Place},
    store::{SignIns, Token},
};

/// Finds the instance a name is in, and the token for it.
#[derive(Clone)]
pub struct Client {
    http: Http,
    sign_ins: SignIns,
    /// Used for names without an address, before the saved ones.
    default: Option<Address>,
    /// A token from outside, and the one instance it is for.
    token: Option<(Address, Token)>,
}

impl Client {
    pub fn new(sign_ins: SignIns) -> Result<Self> {
        Ok(Self {
            http: Http::new(Duration::from_millis(250))?,
            sign_ins,
            default: None,
            token: None,
        })
    }

    /// With the saved sign-ins, `IGLOO_INSTANCE` as the default instance, and `IGLOO_TOKEN` as its
    /// token.
    pub fn from_env() -> Result<Self> {
        let read = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
        let mut client = Self::new(SignIns::from_env())?;
        if let Some(instance) = read("IGLOO_INSTANCE") {
            client = client.default_instance(instance.parse()?);
        }
        if let Some(token) = read("IGLOO_TOKEN") {
            let Some(instance) = client.default.clone() else {
                return Err(Error::SignIn(
                    "IGLOO_TOKEN is set, but not which instance it is for; set IGLOO_INSTANCE too"
                        .into(),
                ));
            };
            client = client.with_token(instance, Token::new(token)?);
        }
        Ok(client)
    }

    /// The instance of names without an address.
    pub fn default_instance(mut self, instance: Address) -> Self {
        self.default = Some(instance);
        self
    }

    /// Use this token for this instance, whatever is saved.
    pub fn with_token(mut self, instance: Address, token: Token) -> Self {
        self.token = Some((instance, token));
        self
    }

    /// Wait this long before trying a failed request again, and longer each time.
    pub fn retry_delay(mut self, delay: Duration) -> Result<Self> {
        self.http = Http::new(delay)?;
        Ok(self)
    }

    pub fn sign_ins(&self) -> &SignIns {
        &self.sign_ins
    }

    /// The address of the default instance, if there is one.
    pub async fn default_address(&self) -> Result<Option<Address>> {
        match &self.default {
            Some(address) => Ok(Some(address.clone())),
            None => Ok(self.sign_ins.instances().await?.into_iter().next()),
        }
    }

    /// An instance, or the default one, with the token there is for it.
    pub async fn instance(&self, address: Option<&Address>) -> Result<Instance> {
        let address = match address {
            Some(address) => address.clone(),
            None => self.default_address().await?.ok_or_else(|| {
                Error::SignIn(
                    "not signed in; use `igloo login data.example.com`, or give the instance's \
                     address too, as in data.example.com/flows"
                        .into(),
                )
            })?,
        };
        let token = match &self.token {
            Some((instance, token)) if *instance == address => Some(token.clone()),
            _ => self.sign_ins.token(&address).await?,
        };
        Ok(Instance {
            http: self.http.clone(),
            address,
            token,
        })
    }

    /// An instance without any token.
    pub fn anonymous(&self, address: Address) -> Instance {
        Instance {
            http: self.http.clone(),
            address,
            token: None,
        }
    }

    /// The dataset or share link of a place, without asking for it yet.
    pub async fn handle(&self, place: &Place) -> Result<Handle> {
        let mut instance = self.instance(place.instance.as_ref()).await?;
        if matches!(place.kind, Kind::Share(_)) {
            // The link is all it needs.
            instance.token = None;
        }
        Ok(Handle {
            instance,
            kind: place.kind.clone(),
        })
    }

    /// Open a dataset by name: its description and list of files.
    pub async fn open(&self, name: &str) -> Result<Dataset> {
        let place = name.parse::<Place>()?.without_path()?;
        self.handle(&place).await?.open().await
    }
}

/// One instance, and maybe a token for it.
#[derive(Clone)]
pub struct Instance {
    pub(crate) http: Http,
    address: Address,
    pub(crate) token: Option<Token>,
}

impl Instance {
    pub fn address(&self) -> &Address {
        &self.address
    }

    pub fn has_token(&self) -> bool {
        self.token.is_some()
    }

    pub fn with_token(mut self, token: Token) -> Self {
        self.token = Some(token);
        self
    }

    /// Say what to do about an error, where the instance did not.
    pub(crate) fn explain(&self, mut error: Error) -> Error {
        if let Error::Api { code, hint, .. } = &mut error {
            let login = format!("igloo login {}", self.address);
            match code.as_str() {
                "SignInNeeded" => *hint = Some(format!("Sign in with `{login}`.")),
                "InvalidToken" => {
                    *hint = Some(format!(
                        "The token may have expired or been revoked. Sign in again with `{login}`."
                    ));
                }
                "NotFound" if self.token.is_none() && hint.is_none() => {
                    *hint = Some(format!("If it is private, sign in first: `{login}`."));
                }
                _ => {}
            }
        }
        error
    }

    async fn send(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        body: Option<&(impl Serialize + Sync)>,
    ) -> Result<(Url, StatusCode, bytes::Bytes)> {
        let url = self
            .address
            .join(["api", "v1"].iter().chain(path).copied(), query);
        let answer = self.http.api(method, &url, self.token.as_ref(), body).await;
        let (status, body) = answer.map_err(|e| self.explain(e))?;
        Ok((url, status, body))
    }

    async fn get<T: DeserializeOwned>(&self, path: &[&str], query: &[(&str, &str)]) -> Result<T> {
        let (url, _, body) = self.send(Method::GET, path, query, None::<&()>).await?;
        parse(&url, &body)
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &[&str],
        body: Option<&(impl Serialize + Sync)>,
    ) -> Result<T> {
        let (url, _, body) = self.send(method, path, &[], body).await?;
        parse(&url, &body)
    }

    async fn delete(&self, path: &[&str], query: &[(&str, &str)]) -> Result<()> {
        let sent = self.send(Method::DELETE, path, query, None::<&()>).await;
        sent.map(drop)
    }

    /// A list inside `{ "<key>": [ … ] }`.
    async fn list<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
        key: &str,
    ) -> Result<Vec<T>> {
        let (url, _, body) = self.send(Method::GET, path, query, None::<&()>).await?;
        let mut answer: Value = parse(&url, &body)?;
        let items = answer.get_mut(key).map(Value::take).unwrap_or_default();
        serde_json::from_value(items).map_err(|e| crate::http::unexpected(&url, e.to_string()))
    }

    pub async fn info(&self) -> Result<InstanceInfo> {
        self.get(&[], &[]).await
    }

    /// The datasets that may be read, or those that match `query`.
    pub async fn datasets(&self, query: Option<&str>) -> Result<Vec<api::Dataset>> {
        let query: Vec<_> = query.map(|q| ("q", q)).into_iter().collect();
        self.list(&["datasets"], &query, "datasets").await
    }

    /// One dataset, without asking for it yet.
    pub fn dataset(&self, slug: &str) -> Handle {
        Handle {
            instance: self.clone(),
            kind: Kind::Dataset(slug.into()),
        }
    }

    pub async fn create_dataset(&self, new: &CreateDataset) -> Result<DatasetDetail> {
        self.call(Method::POST, &["datasets"], Some(new)).await
    }

    pub async fn update_dataset(
        &self,
        slug: &str,
        changes: &UpdateDataset,
    ) -> Result<DatasetDetail> {
        self.call(Method::PATCH, &["datasets", slug], Some(changes))
            .await
    }

    /// Forget a dataset. Its files stay where they are.
    pub async fn forget_dataset(&self, slug: &str) -> Result<()> {
        self.delete(&["datasets", slug], &[]).await
    }

    pub(crate) async fn request_uploads(
        &self,
        slug: &str,
        request: &RequestUploads,
    ) -> Result<UploadsResponse> {
        self.call(Method::POST, &["datasets", slug, "uploads"], Some(request))
            .await
    }

    pub(crate) async fn complete_upload(&self, slug: &str, done: &CompleteUpload) -> Result<()> {
        let path = ["datasets", slug, "uploads", "complete"];
        self.send(Method::POST, &path, &[], Some(done))
            .await
            .map(drop)
    }

    pub async fn shares(&self, slug: &str) -> Result<Vec<Share>> {
        self.list(&["datasets", slug, "shares"], &[], "shares")
            .await
    }

    pub async fn create_share(&self, slug: &str, new: &CreateShare) -> Result<CreatedShare> {
        self.call(Method::POST, &["datasets", slug, "shares"], Some(new))
            .await
    }

    pub async fn revoke_share(&self, id: &str) -> Result<()> {
        self.delete(&["shares", id], &[]).await
    }

    pub async fn buckets(&self) -> Result<Vec<Bucket>> {
        self.list(&["buckets"], &[], "buckets").await
    }

    /// Try a connection without saving it. A failed check is an answer, not an error.
    pub async fn check_connection(&self, connection: &Connection) -> Result<CheckResult> {
        self.call(Method::POST, &["buckets", "check"], Some(connection))
            .await
    }

    pub async fn create_bucket(&self, new: &CreateBucket) -> Result<Bucket> {
        self.call(Method::POST, &["buckets"], Some(new)).await
    }

    pub async fn check_bucket(&self, name: &str) -> Result<CheckResult> {
        self.call(Method::POST, &["buckets", name, "check"], None::<&()>)
            .await
    }

    /// Forget a bucket, and with `datasets` the datasets in it. Its files stay.
    pub async fn forget_bucket(&self, name: &str, datasets: bool) -> Result<()> {
        let query: &[_] = if datasets {
            &[("datasets", "forget")]
        } else {
            &[]
        };
        self.delete(&["buckets", name], query).await
    }

    /// All of one level of a bucket.
    pub async fn objects(&self, bucket: &str, folder: &str) -> Result<BucketObjects> {
        let path = ["buckets", bucket, "objects"];
        let mut all: BucketObjects = self.get(&path, &[("folder", folder)]).await?;
        while let Some(cursor) = all.cursor.take() {
            let query = [("folder", folder), ("cursor", &*cursor)];
            let next: BucketObjects = self.get(&path, &query).await?;
            all.folders.extend(next.folders);
            all.files.extend(next.files);
            all.cursor = next.cursor.filter(|next| *next != cursor);
        }
        Ok(all)
    }

    pub async fn suggestions(&self, bucket: &str) -> Result<Suggestions> {
        self.get(&["buckets", bucket, "suggestions"], &[]).await
    }

    /// Ask to sign in. The owner answers in a browser.
    pub async fn start_device(&self, request: &DeviceRequest) -> Result<DeviceStart> {
        self.call(Method::POST, &["auth", "device"], Some(request))
            .await
    }

    /// Whether the owner has answered. `None` while they have not.
    pub async fn poll_device(&self, start: &DeviceStart) -> Result<Option<DeviceToken>> {
        let body = serde_json::json!({ "deviceCode": start.device_code });
        let path = ["auth", "device", "token"];
        let (url, status, body) = self.send(Method::POST, &path, &[], Some(&body)).await?;
        if status == StatusCode::ACCEPTED {
            return Ok(None);
        }
        parse(&url, &body).map(Some)
    }

    /// The address of a dataset's page, or of a file or folder in it.
    pub fn page(&self, slug: &str, path: &str) -> Url {
        self.address
            .join([slug].into_iter().chain(parts(path)), &[])
    }
}

/// The segments of a path. A folder's last one is empty, for the slash at its end.
fn parts(path: &str) -> impl Iterator<Item = &str> {
    path.split('/').filter(move |_| !path.is_empty())
}

/// A dataset or share link in an instance, to read.
#[derive(Clone)]
pub struct Handle {
    pub(crate) instance: Instance,
    pub(crate) kind: Kind,
}

impl Handle {
    pub fn instance(&self) -> &Instance {
        &self.instance
    }

    pub fn kind(&self) -> &Kind {
        &self.kind
    }

    fn path<'a>(&'a self, last: &'a str) -> Vec<&'a str> {
        let mut path = match &self.kind {
            Kind::Dataset(slug) => vec!["datasets", slug],
            Kind::Share(secret) => vec!["shares", secret],
        };
        if !last.is_empty() {
            path.push(last);
        }
        path
    }

    /// The address of its page, or of a file or folder in it.
    pub fn file_url(&self, path: &str) -> Url {
        match &self.kind {
            Kind::Dataset(slug) => self.instance.page(slug, path),
            Kind::Share(secret) => {
                let start = ["s", secret].into_iter();
                self.instance.address.join(start.chain(parts(path)), &[])
            }
        }
    }

    pub async fn detail(&self) -> Result<DatasetDetail> {
        self.instance.get(&self.path(""), &[]).await
    }

    /// Up to 1000 files. `folder` lists one level, and `""` is the top one.
    pub async fn files(&self, folder: Option<&str>, cursor: Option<&str>) -> Result<FileList> {
        let mut query = vec![("limit", "1000")];
        query.extend(folder.map(|folder| ("folder", folder)));
        query.extend(cursor.map(|cursor| ("cursor", cursor)));
        self.instance.get(&self.path("files"), &query).await
    }

    /// Every file, or everything in one level.
    pub async fn all_files(&self, folder: Option<&str>) -> Result<FileList> {
        let mut all = self.files(folder, None).await?;
        while let Some(cursor) = all.cursor.take() {
            let next = self.files(folder, Some(&cursor)).await?;
            all.files.extend(next.files);
            if let Some(more) = next.folders {
                all.folders.get_or_insert_default().extend(more);
            }
            all.cursor = next.cursor.filter(|next| *next != cursor);
        }
        Ok(all)
    }

    /// The first rows of a file, at most 200.
    pub async fn preview(&self, path: &str, rows: usize) -> Result<Preview> {
        let query = [("path", path), ("rows", &rows.to_string())];
        self.instance.get(&self.path("preview"), &query).await
    }

    pub async fn open(&self) -> Result<Dataset> {
        let (detail, files) = futures::try_join!(self.detail(), self.all_files(None))?;
        Ok(Dataset::new(self.clone(), detail, files.files))
    }
}
