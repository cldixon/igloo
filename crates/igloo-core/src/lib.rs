//! The library every Igloo tool is built on: names, records, manifests, and verified reads.
//!
//! An Igloo dataset is a set of files published from an AT Protocol account. Its record says where
//! the files may be; its manifest says what they must hash to. This crate resolves a name to both
//! and reads the files from whichever location works, checking every byte it returns.
//!
//! Start with [`Client`]:
//!
//! ```no_run
//! # async fn example() -> igloo_core::Result<()> {
//! let client = igloo_core::Client::builder().build()?;
//! let dataset = client.resolve("cldixon.com/usbr@latest").await?;
//! dataset.fetch_all("data").await?;
//! # Ok(()) }
//! ```
//!
//! The format is specified in `docs/spec/format.md`; section numbers in these docs refer to it.
//! Everything async needs a Tokio runtime.

#[cfg(feature = "arrow")]
pub mod arrow;
#[cfg(feature = "sign-in")]
pub mod auth;
#[cfg(feature = "s3")]
pub mod bucket;
pub mod cache;
pub mod client;
pub mod error;
pub mod hash;
mod http;
pub mod identity;
pub mod index;
pub mod location;
pub mod manifest;
pub mod name;
mod private_file;
pub mod progress;
pub mod publish;
pub mod read;
pub mod record;
pub mod site;
#[cfg(test)]
mod testing;

pub use cache::Cache;
pub use client::{Client, ClientBuilder};
pub use error::{Error, LocationProblem, ProblemKind, Result};
pub use hash::{Blake3, Sha256};
pub use http::{RetryPolicy, Transfer};
pub use identity::{AtProto, IdentityConfig, Session};
pub use manifest::{Column, FileEntry, Format, Manifest};
pub use name::{Did, Handle, Name, Ref, Slug};
pub use read::{Dataset, DatasetFile, ReadOptions};
pub use record::NAMESPACE;
