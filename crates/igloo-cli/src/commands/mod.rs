//! One function per command.

pub mod account;
pub mod bucket;
pub mod data;
pub mod manage;

use igloo_core::api::Stats;

use crate::output::{bytes, count};

/// The day of a time.
pub fn day(time: &str) -> String {
    crate::output::line(time.split('T').next().unwrap_or_default())
}

/// `2 files, 617.0 kB`.
pub fn size(stats: Option<&Stats>) -> String {
    match stats {
        Some(stats) => {
            let more = if stats.partial { "over " } else { "" };
            format!(
                "{more}{}, {}",
                count(stats.files, "file"),
                bytes(stats.bytes)
            )
        }
        None => "not counted yet".into(),
    }
}
