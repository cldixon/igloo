//! The parts of AT Protocol that Igloo reads: identities and public records.
//!
//! Everything goes through the [`AtProto`] trait, so another implementation (an SDK, a mock) can
//! replace [`HttpAtProto`]. Signed-in calls go through [`Session`], which sign-in will implement.

use async_trait::async_trait;
use futures::{
    FutureExt,
    future::{Either, select},
};
use serde::Deserialize;
use serde_json::Value;
use url::Url;

use crate::error::{Error, Result};
use crate::http::{Http, RetryPolicy, fetchable, join, loopback_from_env};
use crate::name::{Did, Handle};
use crate::record::SpaceId;

/// The parts of a DID document Igloo uses.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DidDocument {
    pub id: String,
    #[serde(default)]
    pub also_known_as: Vec<String>,
    #[serde(default)]
    pub service: Vec<Service>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub id: String,
    #[serde(rename = "type")]
    pub service_type: String,
    /// Usually a string; other shapes are legal and ignored.
    pub service_endpoint: Value,
}

impl DidDocument {
    /// Whether the account claims this handle.
    pub fn claims(&self, handle: &Handle) -> bool {
        self.handles().any(|claimed| claimed == *handle)
    }

    /// The handles the account claims. Unverified: each must also resolve back to the DID.
    pub fn handles(&self) -> impl Iterator<Item = Handle> + '_ {
        self.also_known_as
            .iter()
            .filter_map(|aka| aka.strip_prefix("at://")?.parse().ok())
    }

    /// The origin of the account's PDS.
    pub fn pds(&self) -> Option<Url> {
        self.service
            .iter()
            .find(|s| {
                s.id.ends_with("#atproto_pds") && s.service_type == "AtprotoPersonalDataServer"
            })
            .and_then(|s| fetchable(s.service_endpoint.as_str()?).ok())
    }
}

/// A record as a PDS returns it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RecordEntry {
    pub uri: String,
    #[serde(default)]
    pub cid: Option<String>,
    pub value: Value,
}

impl RecordEntry {
    /// The last part of the record's `at://` URI.
    pub fn rkey(&self) -> &str {
        self.uri.rsplit('/').next().unwrap_or_default()
    }
}

/// Public reads of the AT Protocol network.
#[async_trait]
pub trait AtProto: Send + Sync {
    /// Which DID a handle points to. One-sided: use [`resolve_handle`] to also check that the
    /// account claims the handle.
    async fn handle_to_did(&self, handle: &Handle) -> Result<Did>;

    /// Fetch a DID's document. Fails with [`Error::DidNotFound`] when there is none.
    async fn did_document(&self, did: &Did) -> Result<DidDocument>;

    /// `com.atproto.repo.getRecord`. `None` when the record does not exist.
    async fn get_record(
        &self,
        pds: &Url,
        repo: &Did,
        collection: &str,
        rkey: &str,
    ) -> Result<Option<RecordEntry>>;

    /// `com.atproto.repo.listRecords`, following every page up to a sane limit.
    async fn list_records(
        &self,
        pds: &Url,
        repo: &Did,
        collection: &str,
    ) -> Result<Vec<RecordEntry>>;
}

/// A signed-in account: what private datasets need from it.
///
/// `auth::StoredSession` implements it for accounts that signed in (cargo feature `sign-in`).
#[async_trait]
pub trait Session: Send + Sync {
    /// The signed-in account.
    fn did(&self) -> &Did;

    /// `com.atproto.space.getDelegationToken` at the account's own PDS. Tokens work once, so this
    /// is called for every request that needs one.
    async fn delegation_token(&self, space: &SpaceId) -> Result<String>;
}

/// Resolve a handle and check that its account claims it.
pub async fn resolve_handle(atproto: &dyn AtProto, handle: &Handle) -> Result<(Did, DidDocument)> {
    let did = atproto.handle_to_did(handle).await?;
    let document = atproto.did_document(&did).await?;
    if document.claims(handle) {
        Ok((did, document))
    } else {
        Err(Error::HandleMismatch {
            handle: handle.clone(),
            did,
        })
    }
}

/// Where to look identities up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityConfig {
    /// The PLC directory. `IGLOO_PLC_URL`.
    pub plc_url: String,
    /// A DNS-over-HTTPS resolver that answers `application/dns-json`. `IGLOO_DOH_URL`.
    pub doh_url: String,
    /// A PDS to ask with `com.atproto.identity.resolveHandle` when DNS and HTTPS have no answer.
    /// For local test networks. `IGLOO_HANDLE_RESOLVER`.
    pub handle_resolver: Option<String>,
}

impl Default for IdentityConfig {
    /// The public network, ignoring the environment.
    fn default() -> Self {
        Self {
            plc_url: "https://plc.directory".into(),
            doh_url: "https://cloudflare-dns.com/dns-query".into(),
            handle_resolver: None,
        }
    }
}

impl IdentityConfig {
    /// The defaults, with the `IGLOO_*` variables applied.
    pub fn from_env() -> Self {
        let var = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
        let default = Self::default();
        Self {
            plc_url: var("IGLOO_PLC_URL").unwrap_or(default.plc_url),
            doh_url: var("IGLOO_DOH_URL").unwrap_or(default.doh_url),
            handle_resolver: var("IGLOO_HANDLE_RESOLVER"),
        }
    }
}

/// [`AtProto`] over plain HTTPS.
pub struct HttpAtProto {
    http: Http,
    plc: Url,
    doh: Url,
    handle_resolver: Option<Url>,
}

impl HttpAtProto {
    pub fn new(config: &IdentityConfig, retry: RetryPolicy) -> Result<Self> {
        Self::with_http(config, Http::new(retry, 8, loopback_from_env())?)
    }

    pub(crate) fn with_http(config: &IdentityConfig, http: Http) -> Result<Self> {
        Ok(Self {
            http,
            plc: fetchable(&config.plc_url)?,
            doh: fetchable(&config.doh_url)?,
            handle_resolver: config
                .handle_resolver
                .as_deref()
                .map(fetchable)
                .transpose()?,
        })
    }

    async fn handle_by_dns(&self, handle: &Handle) -> Result<Did> {
        #[derive(Deserialize)]
        struct Answer {
            #[serde(rename = "Answer", default)]
            answer: Vec<Entry>,
        }
        #[derive(Deserialize)]
        struct Entry {
            #[serde(rename = "type")]
            kind: u16,
            data: String,
        }
        const TXT: u16 = 16;

        let mut url = self.doh.clone();
        url.query_pairs_mut()
            .append_pair("name", &format!("_atproto.{handle}"))
            .append_pair("type", "TXT");
        let answer: Answer = self.http.get_json_as(&url, "application/dns-json").await?;
        let mut dids = answer
            .answer
            .iter()
            .filter(|entry| entry.kind == TXT)
            .filter_map(|entry| {
                // Long values arrive as several quoted strings.
                let text = entry.data.replace("\" \"", "").replace('"', "");
                text.strip_prefix("did=").map(str::to_owned)
            });
        match (dids.next(), dids.next()) {
            (Some(did), None) => did.parse(),
            // Several records contradict each other, which AT Protocol counts as no answer.
            _ => Err(Error::HandleNotFound(handle.clone())),
        }
    }

    async fn handle_by_https(&self, handle: &Handle) -> Result<Did> {
        let url = fetchable(&format!("https://{handle}/.well-known/atproto-did"))?;
        let body = self.http.get(&url, 2048).await?;
        String::from_utf8_lossy(&body).trim().parse()
    }

    async fn handle_by_pds(&self, pds: &Url, handle: &Handle) -> Result<Did> {
        #[derive(Deserialize)]
        struct Output {
            did: Did,
        }
        let mut url = join(pds, "xrpc/com.atproto.identity.resolveHandle");
        url.query_pairs_mut().append_pair("handle", handle.as_str());
        Ok(self.http.get_json::<Output>(&url).await?.did)
    }
}

/// Names that never exist on the public internet (RFC 6761, and AT Protocol's `.test`).
fn is_local_name(handle: &Handle) -> bool {
    matches!(
        handle.as_str().rsplit('.').next(),
        Some("test" | "localhost" | "local" | "internal" | "example" | "invalid")
    )
}

fn is_not_found(error: &Error) -> bool {
    match error {
        Error::Http { status: 404, .. } => true,
        // XRPC reports a missing record as 400 with a code; older servers only in the message.
        Error::Http {
            status: 400,
            message: Some(message),
            ..
        } => message.starts_with("RecordNotFound") || message.contains("Could not locate record"),
        _ => false,
    }
}

#[async_trait]
impl AtProto for HttpAtProto {
    async fn handle_to_did(&self, handle: &Handle) -> Result<Did> {
        let mut failure = Error::HandleNotFound(handle.clone());
        if !(is_local_name(handle) && self.handle_resolver.is_some()) {
            // Both at once: most handles use only one, and the other may take long to fail.
            let dns = self.handle_by_dns(handle).boxed();
            let https = self.handle_by_https(handle).boxed();
            let error = match select(dns, https).await {
                Either::Left((Ok(did), _)) | Either::Right((Ok(did), _)) => return Ok(did),
                Either::Left((Err(error), https)) => match https.await {
                    Ok(did) => return Ok(did),
                    Err(_) => error,
                },
                Either::Right((Err(_), dns)) => match dns.await {
                    Ok(did) => return Ok(did),
                    Err(error) => error,
                },
            };
            tracing::debug!(%handle, %error, "no public handle record");
            // DNS decides what to report. Being offline is not the same as the handle not existing,
            // but a domain without a web server is.
            if error.is_transient() {
                failure = error;
            }
        }
        if let Some(pds) = &self.handle_resolver {
            match self.handle_by_pds(pds, handle).await {
                Ok(did) => return Ok(did),
                Err(error) if error.is_transient() => failure = error,
                Err(error) => tracing::debug!(%handle, %error, "the handle resolver has no answer"),
            }
        }
        Err(failure)
    }

    async fn did_document(&self, did: &Did) -> Result<DidDocument> {
        let url = match did.as_str().strip_prefix("did:web:") {
            Some(host) => {
                let host = host.replace("%3A", ":");
                let local = host.split(':').next() == Some("localhost");
                let scheme = if local { "http" } else { "https" };
                self.http
                    .follow(&format!("{scheme}://{host}/.well-known/did.json"))?
            }
            None => join(&self.plc, did.as_str()),
        };
        let document: DidDocument = self.http.get_json(&url).await.map_err(|e| match e {
            Error::Http {
                status: 404 | 410, ..
            } => Error::DidNotFound(did.clone()),
            other => other,
        })?;
        if document.id != did.as_str() {
            return Err(Error::InvalidResponse {
                url: url.into(),
                reason: format!("the document is for {:?}, not {did}", document.id),
            });
        }
        Ok(document)
    }

    async fn get_record(
        &self,
        pds: &Url,
        repo: &Did,
        collection: &str,
        rkey: &str,
    ) -> Result<Option<RecordEntry>> {
        self.http.check(pds)?;
        let mut url = join(pds, "xrpc/com.atproto.repo.getRecord");
        url.query_pairs_mut()
            .append_pair("repo", repo.as_str())
            .append_pair("collection", collection)
            .append_pair("rkey", rkey);
        match self.http.get_json(&url).await {
            Ok(record) => Ok(Some(record)),
            Err(e) if is_not_found(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn list_records(
        &self,
        pds: &Url,
        repo: &Did,
        collection: &str,
    ) -> Result<Vec<RecordEntry>> {
        #[derive(Deserialize)]
        struct Page {
            records: Vec<RecordEntry>,
            #[serde(default)]
            cursor: Option<String>,
        }
        self.http.check(pds)?;
        let mut records = Vec::new();
        let mut cursor: Option<String> = None;
        // At most 10,000 records, so a server that never stops cannot keep us here.
        for _ in 0..100 {
            let mut url = join(pds, "xrpc/com.atproto.repo.listRecords");
            url.query_pairs_mut()
                .append_pair("repo", repo.as_str())
                .append_pair("collection", collection)
                .append_pair("limit", "100");
            if let Some(cursor) = &cursor {
                url.query_pairs_mut().append_pair("cursor", cursor);
            }
            let page: Page = self.http.get_json(&url).await?;
            let done = page.records.is_empty() || page.cursor.is_none();
            records.extend(page.records);
            if done {
                break;
            }
            cursor = page.cursor;
        }
        Ok(records)
    }
}
