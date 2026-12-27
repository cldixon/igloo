//! Read, query, download and upload the datasets of an [Igloo](https://github.com/cldixon/igloo)
//! instance.
//!
//! ```no_run
//! # async fn example() -> igloo_core::Result<()> {
//! let client = igloo_core::Client::from_env()?;
//! let dataset = client.open("data.example.com/flows").await?;
//! let tables = dataset.tables();
//! let batches = igloo_core::arrow::scan_files(tables, Default::default()).await?.collect().await?;
//! # Ok(())
//! # }
//! ```

pub mod api;
pub mod arrow;
mod client;
mod dataset;
mod download;
mod error;
mod http;
mod name;
pub mod progress;
pub mod sql;
pub mod store;
mod upload;

pub use client::{Client, Handle, Instance};
pub use dataset::{Dataset, RemoteFile};
pub use download::{Downloaded, Outcome};
pub use error::{Error, Result};
pub use name::{Address, Kind, Place, check_path, check_slug};
pub use store::{Kept, SignIns, Token};
pub use upload::{Upload, collect_files};
