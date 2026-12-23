//! A local MCP server for Igloo datasets, on stdin and stdout.
//!
//! Tools: `search`, `describe`, `preview`, `query` and `download`, and with the `publish` feature
//! for a user who can publish, also `publish`, `share` and `unshare`. Everything runs on this machine;
//! only `search` asks the main site.
//!
//! ```no_run
//! # async fn example() -> igloo_core::Result<()> {
//! igloo_mcp::serve_stdio(igloo_mcp::Config::from_env().await?).await
//! # }
//! ```
//!
//! Text in datasets comes from strangers. Every result keeps it inside a marked block, see
//! [`untrusted`].

mod server;
#[cfg(feature = "sql")]
mod sql;
mod table;
pub mod untrusted;

#[cfg(feature = "publish")]
mod publish;

#[cfg(feature = "publish")]
pub use publish::{InstancePublisher, Members, PublishRequest, Published, Publisher};
pub use server::IglooServer;

use igloo_core::{Client, Error, Result, auth::Auth, site::DEFAULT_MAIN_SITE};
use rmcp::ServiceExt;

/// What the server works with.
#[derive(Clone)]
pub struct Config {
    client: Client,
    auth: Option<Auth>,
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
            auth: None,
            main_site,
            #[cfg(feature = "publish")]
            publisher: None,
        }
    }

    /// A default client, which is configured by the `IGLOO_*` variables, and the user's saved
    /// sign-ins. With a publishing token, saved or in `IGLOO_TOKEN`, it can publish too.
    pub async fn from_env() -> Result<Self> {
        let auth = Auth::from_env()?;
        #[allow(unused_mut)]
        let mut config = Self::new(Client::builder().build()?);
        #[cfg(feature = "publish")]
        if std::env::var_os("IGLOO_TOKEN").is_some_and(|token| !token.is_empty())
            || !auth.store().instances().await?.is_empty()
        {
            let publisher = InstancePublisher::new(auth.clone(), config.client.clone());
            config = config.publisher(std::sync::Arc::new(publisher));
        }
        Ok(config.auth(auth))
    }

    /// Read private datasets as whoever is signed in here at the time.
    pub fn auth(mut self, auth: Auth) -> Self {
        self.auth = Some(auth);
        self
    }

    /// The origin `search` asks.
    pub fn main_site(mut self, origin: impl Into<String>) -> Self {
        self.main_site = origin.into();
        self
    }

    /// Offer the `publish`, `share` and `unshare` tools, which act through this.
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
