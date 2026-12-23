//! The main site's search (spec section 6).
// TODO: move into igloo-core when the CLI's `search` needs it too.

use std::time::Duration;

use igloo_core::{Error, Result, manifest::Column};
use serde::{Deserialize, Serialize};

const MAX_ANSWER: usize = 8 * 1024 * 1024;

#[derive(Debug, Default, Serialize)]
pub struct SearchQuery<'a> {
    pub q: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<&'a str>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub column_type: Option<&'a str>,
    pub limit: usize,
}

#[derive(Debug, Deserialize)]
pub struct SearchAnswer {
    pub datasets: Vec<Summary>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Summary {
    pub name: String,
    pub pinned: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub license: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub latest: Option<Latest>,
}

#[derive(Debug, Deserialize)]
pub struct Latest {
    pub version: u64,
    pub files: u64,
    pub bytes: u64,
    pub rows: Option<u64>,
    #[serde(default)]
    pub columns: Vec<Column>,
}

pub struct Site {
    origin: String,
    http: reqwest::Client,
}

impl Site {
    pub fn new(origin: &str) -> Result<Self> {
        let origin = origin.trim_end_matches('/').to_owned();
        let http = reqwest::Client::builder()
            .user_agent(concat!("igloo-mcp/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|error| network(&origin, error))?;
        Ok(Self { origin, http })
    }

    pub async fn search(&self, query: &SearchQuery<'_>) -> Result<SearchAnswer> {
        let url = format!("{}/api/v1/search", self.origin);
        let mut response = self
            .http
            .get(&url)
            .query(query)
            .send()
            .await
            .map_err(|error| network(&url, error))?;
        if !response.status().is_success() {
            return Err(Error::Http {
                status: response.status().as_u16(),
                url,
                message: None,
            });
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| network(&url, e))? {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_ANSWER {
                return Err(Error::InvalidResponse {
                    url,
                    reason: "it is too large".into(),
                });
            }
        }
        serde_json::from_slice(&body).map_err(|error| Error::InvalidResponse {
            url,
            reason: error.to_string(),
        })
    }
}

fn network(url: &str, error: reqwest::Error) -> Error {
    // reqwest's own message stops at "error sending request"; the causes say why.
    let error = error.without_url();
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message = format!("{message}: {cause}");
        source = cause.source();
    }
    Error::Network {
        url: url.into(),
        message,
    }
}
