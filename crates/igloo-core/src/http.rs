//! The one HTTP client: retries, size limits, and errors that say no secrets.
//!
//! It follows no redirects. The one kind Igloo uses, from a file's address to a signed link, is
//! followed by hand in `dataset.rs`, without the token.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::{Bytes, BytesMut};
use reqwest::{Method, RequestBuilder, Response, StatusCode, header};
use serde::{Serialize, de::DeserializeOwned};
use url::Url;

use crate::{
    api::ErrorBody,
    error::{Error, Result},
    name::host,
    store::Token,
};

/// The largest JSON answer accepted.
const MAX_JSON: usize = 32 * 1024 * 1024;

/// The longest a request waits because a server said to with `Retry-After`. Asked for more, it
/// fails at once and says how long.
const MAX_WAIT: Duration = Duration::from_secs(60);

/// Tries per request, including the first.
pub(crate) const ATTEMPTS: u32 = 4;

#[derive(Clone)]
pub(crate) struct Http {
    client: reqwest::Client,
    /// Without a limit on the silence before an answer, which sending a large body looks like.
    uploader: reqwest::Client,
    /// The pause before the second try. Doubles after each.
    delay: Duration,
}

impl Http {
    pub fn new(delay: Duration) -> Result<Self> {
        let builder = || {
            reqwest::Client::builder()
                .user_agent(concat!("igloo/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
        };
        let failed = |e| Error::Unsupported(format!("could not set up HTTP: {e}"));
        Ok(Self {
            // Between reads, so a slow but moving transfer is fine. An instance may take a while
            // to check a bucket or to make many upload links.
            client: builder()
                .read_timeout(Duration::from_secs(90))
                .build()
                .map_err(failed)?,
            uploader: builder().build().map_err(failed)?,
            delay,
        })
    }

    /// PUT bytes to a signed link and return the ETag. One try.
    pub async fn put(&self, url: &Url, size: u64, body: reqwest::Body) -> Result<Option<String>> {
        let request = self
            .uploader
            .put(url.clone())
            // Give up below 50 kB/s, after five minutes at least.
            .timeout(Duration::from_secs(300 + size / 50_000))
            .header(header::CONTENT_LENGTH, size)
            .body(body);
        let response = self.send(request, url).await?;
        if !response.status().is_success() {
            return Err(bucket_refusal(response, url).await);
        }
        let etag = response.headers().get(header::ETAG);
        Ok(etag.and_then(|v| v.to_str().ok()).map(str::to_owned))
    }

    pub fn request(&self, method: Method, url: &Url, token: Option<&Token>) -> RequestBuilder {
        let request = self
            .client
            .request(method, url.clone())
            // Bytes must arrive as they are stored.
            .header(header::ACCEPT_ENCODING, "identity");
        match token {
            Some(token) => request.bearer_auth(token.secret()),
            None => request,
        }
    }

    /// Send a request once. Any answer will do, except 429.
    pub async fn send(&self, request: RequestBuilder, url: &Url) -> Result<Response> {
        let response = request.send().await.map_err(|e| network(url, e))?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            let after = response.headers().get(header::RETRY_AFTER);
            return Err(Error::RateLimited {
                host: host(url),
                retry_after: after
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| retry_after(value, chrono::Utc::now())),
            });
        }
        Ok(response)
    }

    /// Wait before another try, if one could help. `failures` counts them so far, this one too.
    pub async fn pause(&self, error: Error, failures: u32) -> Result<()> {
        if failures >= ATTEMPTS {
            return Err(error);
        }
        let wait = match &error {
            Error::RateLimited {
                retry_after: Some(wait),
                ..
            } if *wait <= MAX_WAIT => *wait,
            error if error.is_transient() => self.delay * 2_u32.pow(failures - 1),
            _ => return Err(error),
        };
        // Not a moment sooner, and not all at once.
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos());
        let jitter = self.delay.mul_f64(f64::from(nanos % 1000) / 1000.0);
        tokio::time::sleep(wait + jitter).await;
        Ok(())
    }

    /// Call an instance's API. Only what changes nothing, or changes the same thing again, is
    /// tried again when the connection fails.
    pub async fn api(
        &self,
        method: Method,
        url: &Url,
        token: Option<&Token>,
        body: Option<&(impl Serialize + Sync)>,
    ) -> Result<(StatusCode, Bytes)> {
        let repeatable = method != Method::POST;
        let mut failures = 0;
        loop {
            let mut request = self.request(method.clone(), url, token);
            if let Some(body) = body {
                request = request.json(body);
            }
            let attempt = async {
                let response = self.send(request, url).await?;
                let status = response.status();
                if status.is_success() {
                    return Ok((status, read(response, url, MAX_JSON).await?));
                }
                Err(refusal(response, url).await)
            };
            let error = match attempt.await {
                Ok(answer) => return Ok(answer),
                Err(error) => error,
            };
            // A refused rate is certain to have changed nothing.
            if !repeatable && !matches!(error, Error::RateLimited { .. }) {
                return Err(error);
            }
            failures += 1;
            self.pause(error, failures).await?;
        }
    }
}

pub(crate) fn parse<T: DeserializeOwned>(url: &Url, body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|e| unexpected(url, format!("this is not Igloo's ({e})")))
}

pub(crate) fn unexpected(url: &Url, reason: impl Into<String>) -> Error {
    Error::UnexpectedAnswer {
        host: host(url),
        reason: reason.into(),
    }
}

/// The error for an answer of an instance that is not a success.
pub(crate) async fn refusal(response: Response, url: &Url) -> Error {
    let status = response.status();
    if status.is_redirection() {
        let to = response.headers().get(header::LOCATION);
        let to = to
            .and_then(|v| v.to_str().ok())
            .and_then(|to| url.join(to).ok());
        // The token stays where it was meant to go.
        return match to {
            Some(to) if to.origin() != url.origin() => unexpected(
                url,
                format!(
                    "it sends you on to {}; use that address if you trust it",
                    to.origin().ascii_serialization()
                ),
            ),
            _ => unexpected(url, format!("status {}", status.as_u16())),
        };
    }
    let host = host(url);
    let body = read(response, url, MAX_JSON).await.unwrap_or_default();
    match serde_json::from_slice::<ErrorBody>(&body) {
        Ok(body) => Error::Api {
            host,
            status: status.as_u16(),
            code: body.error,
            message: body.message,
            hint: body.hint,
            check: body.check,
        },
        Err(_) if status.is_server_error() => Error::Api {
            message: format!("{host} answered {}", status.as_u16()),
            host,
            status: status.as_u16(),
            code: "Failed".into(),
            hint: None,
            check: None,
        },
        Err(_) => unexpected(
            url,
            format!("status {}; is this an Igloo instance?", status.as_u16()),
        ),
    }
}

/// The error for an answer of a bucket that is not a success. S3 explains itself in XML. Only the
/// code is safe to show: the rest can quote the signature.
pub(crate) async fn bucket_refusal(response: Response, url: &Url) -> Error {
    let status = response.status().as_u16();
    let body = read(response, url, 64 * 1024).await.unwrap_or_default();
    let body = String::from_utf8_lossy(&body);
    let code = body
        .split_once("<Code>")
        .and_then(|(_, rest)| rest.split_once("</Code>"))
        .map(|(code, _)| code)
        .filter(|code| code.len() < 60 && code.chars().all(|c| c.is_ascii_alphanumeric()));
    Error::Bucket {
        host: host(url),
        status,
        code: code.map(str::to_owned),
    }
}

/// Read a body into memory.
pub(crate) async fn read(mut response: Response, url: &Url, limit: usize) -> Result<Bytes> {
    let mut body = BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| network(url, e))? {
        if body.len() + chunk.len() > limit {
            return Err(unexpected(url, format!("over {limit} bytes")));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body.freeze())
}

pub(crate) fn network(url: &Url, error: reqwest::Error) -> Error {
    let error = error.without_url();
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message = cause.to_string();
        source = cause.source();
    }
    Error::Network {
        host: host(url),
        message,
    }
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
