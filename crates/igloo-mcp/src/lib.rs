//! A local MCP server for Igloo datasets, on stdin and stdout.
//!
//! Tools: `search`, `describe`, `preview`, `query` and `download`, and with the `publish` feature
//! and a `Publisher`, also `publish`, `share` and `unshare`. Everything runs on this machine;
//! only `search` asks the main site.
//!
//! ```no_run
//! # async fn example() -> igloo_core::Result<()> {
//! igloo_mcp::serve_stdio(igloo_mcp::Config::from_env()?).await
//! # }
//! ```
//!
//! Text in datasets comes from strangers. Every result keeps it inside a marked block, see
//! [`untrusted`].

mod server;
mod site;
#[cfg(feature = "sql")]
mod sql;
mod table;
pub mod untrusted;

#[cfg(feature = "publish")]
mod publish;

#[cfg(feature = "publish")]
pub use publish::{PublishRequest, Published, Publisher};
pub use server::IglooServer;

use igloo_core::{Client, Error, Result};
use rmcp::ServiceExt;

const DEFAULT_MAIN_SITE: &str = "https://igloo.cldixon.dev";

/// What the server works with.
#[derive(Clone)]
pub struct Config {
    client: Client,
    main_site: String,
    #[cfg(feature = "publish")]
    publisher: Option<std::sync::Arc<dyn Publisher>>,
}

impl Config {
    /// Use this client to read datasets. The main site comes from `IGLOO_MAIN_SITE`.
    pub fn new(client: Client) -> Self {
        let main_site = std::env::var("IGLOO_MAIN_SITE")
            .ok()
            .filter(|url| !url.is_empty())
            .unwrap_or_else(|| DEFAULT_MAIN_SITE.into());
        Self {
            client,
            main_site,
            #[cfg(feature = "publish")]
            publisher: None,
        }
    }

    /// A default client, which is configured by the `IGLOO_*` variables.
    pub fn from_env() -> Result<Self> {
        Ok(Self::new(Client::builder().build()?))
    }

    /// The origin `search` asks.
    pub fn main_site(mut self, origin: impl Into<String>) -> Self {
        self.main_site = origin.into();
        self
    }

    /// Offer the `publish`, `share` and `unshare` tools, which act through this.
    // TODO(core-publish): once igloo-core can publish, implement `Publisher` on its client, here
    // or in the CLI, and set it by default when the user is signed in to an instance.
    #[cfg(feature = "publish")]
    pub fn publisher(mut self, publisher: std::sync::Arc<dyn Publisher>) -> Self {
        self.publisher = Some(publisher);
        self
    }
}

/// Serve MCP on stdin and stdout until the client closes them. Nothing else may write to stdout.
pub async fn serve_stdio(config: Config) -> Result<()> {
    serve(config, rmcp::transport::io::stdio_pipes()).await
}

/// Serve MCP on any pair of streams.
pub async fn serve<R, W>(config: Config, streams: (R, W)) -> Result<()>
where
    R: tokio::io::AsyncRead + Send + Unpin + 'static,
    W: tokio::io::AsyncWrite + Send + Unpin + 'static,
{
    let other = |error: String| Error::Io(std::io::Error::other(error));
    let service = IglooServer::new(config)?
        .serve(streams)
        .await
        .map_err(|error| other(error.to_string()))?;
    service
        .waiting()
        .await
        .map_err(|error| other(error.to_string()))?;
    Ok(())
}
