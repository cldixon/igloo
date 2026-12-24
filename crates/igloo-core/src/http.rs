//! The one HTTP client: retries, size limits, URL redaction and transfer counts.

#[cfg(feature = "publish")]
use std::collections::BTreeMap;
use std::{
    ops::Range,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bytes::{Bytes, BytesMut};
use reqwest::{StatusCode, header};
use serde::de::DeserializeOwned;
use tokio::sync::{Semaphore, SemaphorePermit};
use url::Url;

use crate::error::{Error, Result};
use crate::manifest::MAX_MANIFEST_BYTES;
use crate::record::{is_allowed_scheme, is_loopback};

/// The largest JSON answer accepted from an identity or records service.
pub(crate) const MAX_JSON: u64 = 8 * 1024 * 1024;

/// The longest a request waits, over all its tries, because a service said to with `Retry-After`.
/// Asked for more, it fails at once and says how long.
const MAX_RATE_LIMIT_WAIT: Duration = Duration::from_secs(60);

/// When to try a failed request again. Only connection problems, 408, 425, 429 and 5xx are.
/// A 429 is tried again when its `Retry-After` says, if that is within a minute.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// Tries per request, including the first. At least 1.
    pub attempts: u32,
    /// Pause before the second try; doubles after each, with some jitter.
    pub base_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            attempts: 3,
            base_delay: Duration::from_millis(200),
        }
    }
}

/// How much has been fetched, for progress displays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Transfer {
    pub requests: u64,
    /// Body bytes received, from every service.
    pub bytes: u64,
}

#[derive(Clone)]
pub(crate) struct Http {
    client: reqwest::Client,
    /// For requests that send much or wait long: no limit on the silence before an answer, and no
    /// redirects. Every request through it sets its own time limit.
    patient: reqwest::Client,
    retry: RetryPolicy,
    /// Bounds the requests for file data in flight.
    data: Arc<Semaphore>,
    counts: Arc<(AtomicU64, AtomicU64)>,
    /// Whether records may send this client to services on this very machine.
    allow_loopback: bool,
}

/// `IGLOO_ALLOW_LOOPBACK=1`, for local development.
pub(crate) fn loopback_from_env() -> bool {
    std::env::var("IGLOO_ALLOW_LOOPBACK").is_ok_and(|value| matches!(&*value, "1" | "true"))
}

impl Http {
    pub fn new(retry: RetryPolicy, concurrency: usize, allow_loopback: bool) -> Result<Self> {
        let failed = |e| Error::Unsupported(format!("could not set up HTTP: {e}"));
        let builder = || {
            reqwest::Client::builder()
                .user_agent(concat!("igloo/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(10))
        };
        let patient = builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(failed)?;
        let client = builder()
            // Between reads, so a slow but moving download is fine.
            .read_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                // A service on this machine may send us to another one; a stranger's may not.
                let local = allow_loopback || attempt.previous().first().is_some_and(is_loopback);
                if attempt.previous().len() > 5 {
                    attempt.error("too many redirects")
                } else if !is_allowed_scheme(attempt.url()) {
                    attempt.error("redirected to a URL that is not https")
                } else if !local && is_loopback(attempt.url()) {
                    attempt.error("redirected to this computer")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(failed)?;
        Ok(Self {
            client,
            patient,
            retry,
            data: Arc::new(Semaphore::new(concurrency.max(1))),
            counts: Arc::default(),
            allow_loopback,
        })
    }

    /// Check a URL that came from a record or a service rather than from this machine's user.
    /// Someone else's data must not make this client call services on the user's computer.
    pub fn check(&self, url: &Url) -> Result<()> {
        if !self.allow_loopback && is_loopback(url) {
            return Err(Error::Unsupported(format!(
                "{} is on this computer; set IGLOO_ALLOW_LOOPBACK=1 to follow such links while \
                 developing",
                redact(url)
            )));
        }
        Ok(())
    }

    /// [`fetchable`] and [`check`](Self::check).
    pub fn follow(&self, url: &str) -> Result<Url> {
        let url = fetchable(url)?;
        self.check(&url)?;
        Ok(url)
    }

    pub fn transfer(&self) -> Transfer {
        Transfer {
            requests: self.counts.0.load(Ordering::Relaxed),
            bytes: self.counts.1.load(Ordering::Relaxed),
        }
    }

    /// Run `attempt` until it succeeds, fails for good, or runs out of tries.
    pub async fn retrying<T, F: Future<Output = Result<T>>>(
        &self,
        mut attempt: impl FnMut() -> F,
    ) -> Result<T> {
        let mut delay = self.retry.base_delay;
        let mut patience = MAX_RATE_LIMIT_WAIT;
        for _ in 1..self.retry.attempts {
            match attempt().await {
                Err(Error::RateLimited {
                    url,
                    retry_after: Some(wait),
                }) => {
                    let Some(left) = patience.checked_sub(wait) else {
                        return Err(Error::RateLimited {
                            url,
                            retry_after: Some(wait),
                        });
                    };
                    patience = left;
                    tracing::debug!(%url, ?wait, "too many requests, waiting");
                    // Not a moment sooner, and not all at once.
                    tokio::time::sleep(wait + jitter(self.retry.base_delay)).await;
                }
                Err(error) if error.is_transient() => {
                    tracing::debug!(%error, "retrying");
                    tokio::time::sleep(jitter(delay)).await;
                    delay = (delay * 2).min(Duration::from_secs(10));
                }
                result => return result,
            }
        }
        attempt().await
    }

    /// Send one request. Any status that is not a success is an error.
    async fn send(&self, request: reqwest::RequestBuilder, url: &Url) -> Result<reqwest::Response> {
        self.counts.0.fetch_add(1, Ordering::Relaxed);
        let response = request
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|e| network(url, e))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        if let Some(error) = rate_limited(&response, url) {
            return Err(error);
        }
        // Services explain themselves as `{ "error", "message" }`. Anything else is not worth showing.
        let body = self
            .read_body(response, url, 16 * 1024)
            .await
            .unwrap_or_default();
        let message = serde_json::from_slice::<ErrorBody>(&body)
            .ok()
            .map(ErrorBody::text);
        Err(Error::Http {
            url: redact(url),
            status: status.as_u16(),
            message,
        })
    }

    /// Call a JSON API as its user. An answer that is not a success is the inner error.
    pub async fn api<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        url: &Url,
        authorization: Option<&str>,
        body: Option<&(impl serde::Serialize + Sync)>,
    ) -> Result<Result<T, Refusal>> {
        let mut request = self
            .patient
            .request(method, url.clone())
            .timeout(Duration::from_secs(15 * 60))
            .header(header::ACCEPT, "application/json");
        if let Some(authorization) = authorization {
            request = request.header(header::AUTHORIZATION, authorization);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        self.counts.0.fetch_add(1, Ordering::Relaxed);
        let response = request.send().await.map_err(|e| network(url, e))?;
        let status = response.status();
        if let Some(error) = rate_limited(&response, url) {
            return Err(error);
        }
        let body = self
            .read_body(response, url, MAX_MANIFEST_BYTES * 4)
            .await?;
        if status.is_success() {
            return parse_json(url, &body).map(Ok);
        }
        Ok(Err(Refusal {
            status: status.as_u16(),
            error: serde_json::from_slice(&body).ok(),
        }))
    }

    /// POST without a body to a service that answers nothing worth reading.
    #[cfg(feature = "sign-in")]
    pub async fn post_empty(&self, url: &Url, authorization: &str) -> Result<()> {
        let request = self
            .patient
            .post(url.clone())
            .timeout(Duration::from_secs(10))
            .header(header::AUTHORIZATION, authorization);
        self.send(request, url).await.map(drop)
    }

    /// Send a request that another library built, and hand it any answer. Follows no redirects.
    #[cfg(feature = "sign-in")]
    pub async fn raw(&self, request: http::Request<Vec<u8>>) -> Result<http::Response<Vec<u8>>> {
        let url = self.follow(&request.uri().to_string())?;
        let mut request = reqwest::Request::try_from(request).map_err(|e| network(&url, e))?;
        *request.timeout_mut() = Some(Duration::from_secs(60));
        self.counts.0.fetch_add(1, Ordering::Relaxed);
        let response = self
            .patient
            .execute(request)
            .await
            .map_err(|e| network(&url, e))?;
        let mut answer = http::Response::builder().status(response.status());
        for (name, value) in response.headers() {
            answer = answer.header(name, value);
        }
        let body = self.read_body(response, &url, MAX_JSON).await?;
        answer
            .body(body.into())
            .map_err(|e| Error::InvalidResponse {
                url: redact(&url),
                reason: e.to_string(),
            })
    }

    /// PUT `length` bytes to a signed link and return the ETag. One try.
    #[cfg(feature = "publish")]
    pub async fn put(
        &self,
        url: &Url,
        headers: &BTreeMap<String, String>,
        length: u64,
        body: reqwest::Body,
    ) -> Result<Option<String>> {
        self.counts.0.fetch_add(1, Ordering::Relaxed);
        // Give up below 50 kB/s, after five minutes at least.
        let limit = Duration::from_secs(300 + length / 50_000);
        let mut request = self
            .patient
            .put(url.clone())
            .timeout(limit)
            .header(header::CONTENT_LENGTH, length);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let response = request
            .body(body)
            .send()
            .await
            .map_err(|e| network(url, e))?;
        let status = response.status();
        if status.is_success() {
            let etag = response.headers().get(header::ETAG);
            return Ok(etag.and_then(|v| v.to_str().ok()).map(str::to_owned));
        }
        if let Some(error) = rate_limited(&response, url) {
            return Err(error);
        }
        // S3 answers in XML. Only the code is safe to show: the rest can quote the signature.
        let body = self.read_body(response, url, 64 * 1024).await;
        let body = String::from_utf8_lossy(&body.unwrap_or_default()).into_owned();
        let code = body
            .split_once("<Code>")
            .and_then(|(_, rest)| rest.split_once("</Code>"))
            .map(|(code, _)| code.chars().take(100).collect());
        Err(Error::Http {
            url: redact(url),
            status: status.as_u16(),
            message: code,
        })
    }

    async fn read_body(
        &self,
        mut response: reqwest::Response,
        url: &Url,
        limit: u64,
    ) -> Result<Bytes> {
        let too_big = || Error::InvalidResponse {
            url: redact(url),
            reason: format!("over {limit} bytes"),
        };
        let expected = response.content_length().unwrap_or(0);
        if expected > limit {
            return Err(too_big());
        }
        let mut body = BytesMut::with_capacity(expected as usize);
        while let Some(chunk) = self.chunk(&mut response, url).await? {
            if (body.len() + chunk.len()) as u64 > limit {
                return Err(too_big());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body.freeze())
    }

    async fn chunk(&self, response: &mut reqwest::Response, url: &Url) -> Result<Option<Bytes>> {
        let chunk = response.chunk().await.map_err(|e| network(url, e))?;
        self.counts.1.fetch_add(
            chunk.as_ref().map_or(0, Bytes::len) as u64,
            Ordering::Relaxed,
        );
        Ok(chunk)
    }

    /// GET a small document whole.
    pub async fn get(&self, url: &Url, limit: u64) -> Result<Bytes> {
        self.get_as(url, "*/*", limit).await
    }

    async fn get_as(&self, url: &Url, accept: &str, limit: u64) -> Result<Bytes> {
        self.retrying(async || {
            let request = self.client.get(url.clone()).header(header::ACCEPT, accept);
            let response = self.send(request, url).await?;
            self.read_body(response, url, limit).await
        })
        .await
    }

    pub async fn get_json<T: DeserializeOwned>(&self, url: &Url) -> Result<T> {
        self.get_json_as(url, "application/json").await
    }

    /// For services that choose their format by the `accept` header.
    pub async fn get_json_as<T: DeserializeOwned>(&self, url: &Url, accept: &str) -> Result<T> {
        let body = self.get_as(url, accept, MAX_JSON).await?;
        parse_json(url, &body)
    }

    /// POST JSON once, without retrying.
    pub async fn post_json<T: DeserializeOwned>(
        &self,
        url: &Url,
        body: &impl serde::Serialize,
    ) -> Result<T> {
        let response = self
            .send(self.client.post(url.clone()).json(body), url)
            .await?;
        let body = self.read_body(response, url, 256 * 1024 * 1024).await?;
        parse_json(url, &body)
    }

    /// GET exactly `range`, which must not be empty.
    pub async fn get_range(&self, url: &Url, range: Range<u64>) -> Result<Bytes> {
        let _permit = self.data.acquire().await;
        self.retrying(async || {
            let length = range.end - range.start;
            let request = self.client.get(url.clone()).header(
                header::RANGE,
                format!("bytes={}-{}", range.start, range.end - 1),
            );
            let response = self.send(request, url).await?;
            if response.status() != StatusCode::PARTIAL_CONTENT {
                return Err(Error::RangeUnsupported { url: redact(url) });
            }
            let wrong = |reason: String| Error::InvalidResponse {
                url: redact(url),
                reason,
            };
            let sent = response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok());
            let start =
                sent.and_then(|v| v.strip_prefix("bytes ")?.split('-').next()?.parse().ok());
            if start != Some(range.start) {
                return Err(wrong(format!(
                    "asked for bytes at {}, got {sent:?}",
                    range.start
                )));
            }
            let body = self.read_body(response, url, length).await?;
            if body.len() as u64 != length {
                return Err(wrong(format!("got {} of {length} bytes", body.len())));
            }
            Ok(body)
        })
        .await
    }

    /// GET a whole object piece by piece. One try: the caller has to start over before another.
    pub async fn download(&self, url: &Url) -> Result<Download<'_>> {
        let permit = self.data.acquire().await.ok();
        let response = self.send(self.client.get(url.clone()), url).await?;
        Ok(Download {
            http: self,
            response,
            url: url.clone(),
            _permit: permit,
        })
    }
}

/// A response body being read.
pub(crate) struct Download<'a> {
    http: &'a Http,
    response: reqwest::Response,
    url: Url,
    _permit: Option<SemaphorePermit<'a>>,
}

impl Download<'_> {
    pub async fn next(&mut self) -> Result<Option<Bytes>> {
        self.http.chunk(&mut self.response, &self.url).await
    }
}

/// How an API said no.
pub(crate) struct Refusal {
    pub status: u16,
    /// Absent when the answer was not in the API's format.
    pub error: Option<crate::publish::ApiError>,
}

#[derive(serde::Deserialize)]
struct ErrorBody {
    error: String,
    #[serde(default)]
    message: Option<String>,
}

impl ErrorBody {
    fn text(self) -> String {
        match self.message {
            Some(message) => format!("{}: {message}", self.error),
            None => self.error,
        }
    }
}

fn parse_json<T: DeserializeOwned>(url: &Url, body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|e| Error::InvalidResponse {
        url: redact(url),
        reason: e.to_string(),
    })
}

/// A URL without its query, which is where signed links keep their signature.
pub(crate) fn redact(url: &Url) -> String {
    let mut url = url.clone();
    url.set_query(None);
    url.set_fragment(None);
    url.into()
}

fn network(url: &Url, error: reqwest::Error) -> Error {
    let error = error.without_url();
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message = format!("{message}: {cause}");
        source = cause.source();
    }
    if error.is_redirect() {
        // Not transient: the same redirect would come back.
        return Error::InvalidResponse {
            url: redact(url),
            reason: message,
        };
    }
    Error::Network {
        url: redact(url),
        message,
    }
}

/// The error for a 429, from any service.
fn rate_limited(response: &reqwest::Response, url: &Url) -> Option<Error> {
    if response.status() != StatusCode::TOO_MANY_REQUESTS {
        return None;
    }
    let after = response.headers().get(header::RETRY_AFTER);
    Some(Error::RateLimited {
        url: redact(url),
        retry_after: after
            .and_then(|value| value.to_str().ok())
            .and_then(|value| retry_after(value, chrono::Utc::now())),
    })
}

/// `Retry-After` is a number of seconds or a date.
fn retry_after(value: &str, now: chrono::DateTime<chrono::Utc>) -> Option<Duration> {
    let value = value.trim();
    if let Ok(seconds) = value.parse() {
        return Some(Duration::from_secs(seconds));
    }
    let at = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(at.signed_duration_since(now).to_std().unwrap_or_default())
}

/// 50% to 100% of `delay`, so that parallel requests do not all return at once.
fn jitter(delay: Duration) -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    delay.mul_f64(0.5 + f64::from(nanos % 1000) / 2000.0)
}

/// Parse a URL the user chose: https, or http on this machine. For any other, see [`Http::follow`].
pub(crate) fn fetchable(url: &str) -> Result<Url> {
    let invalid = |reason: &str| Error::InvalidUrl {
        // It may be a signed link.
        url: url.split(['?', '#']).next().unwrap_or_default().into(),
        reason: reason.into(),
    };
    let url = Url::parse(url).map_err(|e| invalid(&e.to_string()))?;
    if is_allowed_scheme(&url) {
        Ok(url)
    } else {
        Err(invalid("it must be https"))
    }
}

/// `path` on the same host as `base`, below its path.
pub(crate) fn join(base: &Url, path: &str) -> Url {
    let mut url = base.clone();
    url.set_path(&format!("{}/{path}", base.path().trim_end_matches('/')));
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_retry_after() {
        let now = "2026-12-24T10:00:00Z".parse().unwrap();
        let read = |value| retry_after(value, now).map(|wait| wait.as_secs());
        assert_eq!(read("7"), Some(7));
        assert_eq!(read("Thu, 24 Dec 2026 10:00:30 GMT"), Some(30));
        assert_eq!(read("Thu, 24 Dec 2026 09:00:00 GMT"), Some(0));
        for wrong in ["", "-1", "soon", "1.5"] {
            assert_eq!(read(wrong), None, "{wrong}");
        }
    }
}
