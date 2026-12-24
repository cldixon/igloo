//! The client of an instance's tool API.

#[cfg(feature = "publish")]
use std::path::Path;
use std::{path::PathBuf, sync::Arc};

use reqwest::Method;
use serde::{Serialize, de::DeserializeOwned};
use url::Url;

use super::*;
use crate::client::Client;
use crate::error::{Error, Result};
use crate::http::{Http, RetryPolicy, fetchable, join, loopback_from_env};
use crate::location::GateClient;
use crate::name::{Authority, Slug};
use crate::record::is_loopback;

/// Every publishing token starts with this.
pub const TOKEN_PREFIX: &str = "igloo_pat_";

/// Speaks an instance's tool API with a publishing token.
#[derive(Clone)]
pub struct InstanceClient {
    http: Http,
    origin: Url,
    token: Arc<str>,
    #[cfg_attr(not(feature = "publish"), allow(dead_code))]
    state_dir: Option<PathBuf>,
}

/// Leaves the token out.
impl std::fmt::Debug for InstanceClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "InstanceClient({})", self.origin)
    }
}

impl InstanceClient {
    /// `url` is the instance's origin, such as `https://data.example.com`.
    pub fn new(url: &str, token: &str) -> Result<Self> {
        let mut origin = fetchable(url.trim())?;
        origin.set_query(None);
        origin.set_fragment(None);
        origin.set_path("");
        let token = token.trim();
        if !token.starts_with(TOKEN_PREFIX) || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::SignIn(format!(
                "that is not a publishing token: they start with {TOKEN_PREFIX}"
            )));
        }
        let local = loopback_from_env() || is_loopback(&origin);
        Ok(Self {
            http: Http::new(RetryPolicy::default(), 8, local)?,
            origin,
            token: token.into(),
            state_dir: Some(crate::Cache::default_dir().join("uploads")),
        })
    }

    /// Where to remember unfinished uploads of large files. Default: `uploads` in the cache.
    pub fn with_state_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.state_dir = dir;
        self
    }

    pub fn origin(&self) -> &Url {
        &self.origin
    }

    #[cfg(feature = "publish")]
    pub(super) fn state_dir(&self) -> Option<&Path> {
        self.state_dir.as_deref()
    }

    #[cfg(feature = "publish")]
    pub(super) fn http(&self) -> &Http {
        &self.http
    }

    /// Check a signed link before following it.
    #[cfg(feature = "publish")]
    pub(super) fn link(&self, url: &str) -> Result<Url> {
        self.http.follow(url)
    }

    /// The same instance's gate, for its public routes.
    pub fn gate(&self) -> Result<GateClient> {
        GateClient::new(self.origin.as_str())
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        query: Option<(&str, &str)>,
        body: Option<&(impl Serialize + Sync)>,
    ) -> Result<T> {
        let mut url = join(&self.origin, &format!("igloo/v1/{path}"));
        if let Some((name, value)) = query {
            url.query_pairs_mut().append_pair(name, value);
        }
        let authorization = format!("Bearer {}", self.token);
        self.http
            .api(method, &url, Some(&authorization), body)
            .await?
            .map_err(|refusal| self.refused(refusal.status, refusal.error))
    }

    fn refused(&self, status: u16, error: Option<ApiError>) -> Error {
        let url = self.origin.origin().ascii_serialization();
        let (code, message, expected) = match error {
            Some(error) => (error.error, error.message, error.expected),
            None => (
                "without an explanation".into(),
                "is this an igloo instance?".into(),
                None,
            ),
        };
        let explained = if message.is_empty() {
            code.clone()
        } else {
            message.clone()
        };
        match (code.as_str(), expected, status) {
            ("ReadOnly", ..) => Error::ReadOnly,
            ("KeyTaken", ..) => Error::KeyTaken(explained),
            ("UploadsOff", ..) => Error::UploadsOff(explained),
            ("VersionConflict", Some(expected), _) => Error::VersionConflict { expected },
            (_, _, 401) => Error::Unauthorized {
                url,
                message: explained,
            },
            (_, _, 403) => Error::Forbidden {
                url,
                message: explained,
            },
            _ => Error::Instance {
                url,
                status,
                code,
                message,
            },
        }
    }

    /// GET with retries.
    async fn get<T: DeserializeOwned>(&self, path: &str, query: Option<(&str, &str)>) -> Result<T> {
        self.http
            .retrying(|| self.call(Method::GET, path, query, None::<&()>))
            .await
    }

    pub async fn whoami(&self) -> Result<WhoAmI> {
        self.get("whoami", None).await
    }

    pub async fn next_version(&self, dataset: &Slug) -> Result<NextVersion> {
        self.get("next-version", Some(("dataset", dataset.as_str())))
            .await
    }

    /// Everything the owner has, public and private. Needs a token with [`Action::Read`].
    pub async fn datasets(&self) -> Result<Vec<OwnedDataset>> {
        let owned: OwnedDatasets = self.get("datasets", None).await?;
        Ok(owned.datasets)
    }

    /// Every version of a dataset, public or private. Needs a token with [`Action::Read`] or
    /// [`Action::Publish`]. `None` from an instance too old to answer, or without the dataset.
    pub async fn versions(&self, dataset: &Slug) -> Result<Option<Versions>> {
        let query = Some(("dataset", dataset.as_str()));
        match self.get("versions", query).await {
            Ok(versions) => Ok(Some(versions)),
            Err(Error::Instance { status: 404, .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Change a dataset's title, description, licence, tags or README, without a new version.
    /// A field left out stays as it is; an empty one is removed. Returns the dataset as it is now.
    /// Needs a token with [`Action::Publish`].
    pub async fn edit_metadata(&self, dataset: &Slug, meta: Meta) -> Result<OwnedDataset> {
        meta.validate()?;
        let request = MetadataRequest {
            dataset: dataset.clone(),
            meta,
        };
        self.edit("metadata", &request).await
    }

    /// Change where a dataset's record says its files are. Returns the dataset as it is now. Needs
    /// a token with [`Action::Publish`].
    pub async fn edit_locations(&self, request: &LocationsRequest) -> Result<OwnedDataset> {
        self.edit("locations", request).await
    }

    /// Making the same change twice changes nothing, so a retry is safe.
    async fn edit(&self, path: &str, request: &(impl Serialize + Sync)) -> Result<OwnedDataset> {
        self.http
            .retrying(|| self.call(Method::POST, path, None, Some(request)))
            .await
            .map_err(|error| match error {
                // What a gate says to a path it does not know. Real refusals explain themselves.
                Error::Instance {
                    status: 404,
                    url,
                    message,
                    ..
                } if message.is_empty() => Error::Unsupported(format!(
                    "the instance at {url} does not know how to do this yet; update it"
                )),
                error => error,
            })
    }

    /// Fail when the name is someone else's than the instance's owner.
    pub async fn check_owner(&self, client: &Client, name: &Name, who: &WhoAmI) -> Result<()> {
        let same = match &name.authority {
            Authority::Did(did) => *did == who.owner,
            Authority::Handle(handle) if who.handle.as_ref() == Some(handle) => true,
            authority => client.identify(authority).await? == who.owner,
        };
        if same {
            return Ok(());
        }
        let owner = who.handle.as_ref();
        let owner = owner.map_or(who.owner.as_str(), |handle| handle.as_str());
        Err(Error::Unsupported(format!(
            "this instance belongs to {owner}, so it cannot change {name}"
        )))
    }

    /// Who may read a private dataset. Needs a token with [`Action::Share`].
    pub async fn members(&self, dataset: &Slug) -> Result<Vec<Member>> {
        let members: Members = self
            .get("members", Some(("dataset", dataset.as_str())))
            .await?;
        Ok(members.members)
    }

    /// Add and remove members. Adding someone twice changes nothing, so a retry is safe.
    pub async fn update_members(&self, request: &MembersRequest) -> Result<MembersUpdate> {
        self.http
            .retrying(|| self.call(Method::POST, "members", None, Some(request)))
            .await
    }

    /// Ask where to send objects. The answer is in the order of `objects`. An instance answers for
    /// at most [`MAX_OBJECTS_PER_REQUEST`] objects and [`MAX_PARTS_PER_REQUEST`] parts at a time.
    pub async fn uploads(
        &self,
        dataset: &Slug,
        objects: Vec<UploadObject>,
    ) -> Result<Vec<UploadTarget>> {
        let parts = objects.iter().map(UploadObject::parts);
        let parts = parts.fold(0, u64::saturating_add);
        if objects.len() > MAX_OBJECTS_PER_REQUEST || parts > MAX_PARTS_PER_REQUEST {
            return Err(Error::Unsupported(format!(
                "{} objects in {parts} parts are too many for one request; an instance takes \
                 {MAX_OBJECTS_PER_REQUEST} objects and {MAX_PARTS_PER_REQUEST} parts",
                objects.len()
            )));
        }
        let request = UploadsRequest {
            dataset: dataset.clone(),
            objects,
        };
        let response: UploadsResponse = self
            .http
            .retrying(|| self.call(Method::POST, "uploads", None, Some(&request)))
            .await?;
        if response.objects.len() != request.objects.len() {
            return Err(Error::InvalidResponse {
                url: self.origin.to_string(),
                reason: "it did not answer for every object".into(),
            });
        }
        Ok(response.objects)
    }

    /// Put the parts of a multipart upload together.
    pub async fn complete_upload(&self, request: &CompleteUpload) -> Result<()> {
        let _: CompletedUpload = self
            .call(Method::POST, "uploads/complete", None, Some(request))
            .await?;
        Ok(())
    }

    /// Publish a manifest that is already in the bucket. One request, never repeated: if its
    /// answer is lost, look at [`next_version`](Self::next_version).
    pub async fn publish(&self, request: &PublishRequest) -> Result<PublishResponse> {
        self.call(Method::POST, "publish", None, Some(request))
            .await
    }
}
