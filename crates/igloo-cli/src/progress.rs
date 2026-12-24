//! A progress bar on standard error. Shows nothing when that is not a terminal.

use igloo_core::progress::Progress;
use indicatif::{ProgressBar, ProgressStyle};

pub struct Bar(ProgressBar);

impl Bar {
    /// `what` is `Downloading` or so.
    pub fn new(what: &'static str) -> Self {
        let bar = ProgressBar::no_length().with_message(what);
        let style = "{msg:12} {wide_bar} {decimal_bytes:>9} of {decimal_total_bytes}, {eta} left";
        if let Ok(style) = ProgressStyle::with_template(style) {
            bar.set_style(style);
        }
        Self(bar)
    }
}

impl Progress for Bar {
    fn start(&self, bytes: u64) {
        self.0.set_length(bytes);
    }

    fn advance(&self, bytes: i64) {
        if bytes >= 0 {
            self.0.inc(bytes as u64);
        } else {
            self.0.dec(bytes.unsigned_abs());
        }
    }

    fn finish(&self) {
        self.0.finish_and_clear();
    }
}

impl Drop for Bar {
    fn drop(&mut self) {
        self.0.finish_and_clear();
    }
}
