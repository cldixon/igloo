//! The writing tools' connection to whatever publishes for the user.

use std::path::PathBuf;

use igloo_core::Result;

/// What to publish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishRequest {
    /// The folder to publish: every file in it.
    pub dir: PathBuf,
    /// `handle/dataset`.
    pub name: String,
    pub private: bool,
    pub note: Option<String>,
}

/// A version that was published.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Published {
    pub name: String,
    pub pinned: String,
    pub version: u64,
}

/// Publishes and shares as the user.
///
/// TODO(core-publish): igloo-core has no publishing client yet. When it does, implement this on it.
#[async_trait::async_trait]
pub trait Publisher: Send + Sync {
    async fn publish(&self, request: PublishRequest) -> Result<Published>;

    /// Change who can read a private dataset. People are handles or DIDs. Returns everyone who
    /// can read it afterwards.
    async fn change_members(
        &self,
        name: &str,
        add: &[String],
        remove: &[String],
    ) -> Result<Vec<String>>;
}
