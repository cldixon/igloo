//! A progress bar on standard error. Shows nothing when that is not a terminal.

use std::sync::{Arc, Mutex, PoisonError};

use igloo_core::progress::{Progress, Stage};
use indicatif::{ProgressBar, ProgressStyle};

#[derive(Default)]
pub struct Bar(Mutex<Option<ProgressBar>>);

impl Bar {
    pub fn show() -> Arc<dyn Progress> {
        Arc::new(Self::default())
    }

    fn with(&self, f: impl FnOnce(&ProgressBar)) {
        if let Some(bar) = &*self.0.lock().unwrap_or_else(PoisonError::into_inner) {
            f(bar);
        }
    }
}

impl Progress for Bar {
    fn start(&self, stage: Stage, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let what = match stage {
            Stage::Hashing => "Hashing",
            Stage::Uploading => "Uploading",
            Stage::Downloading => "Downloading",
        };
        let style = "{msg:12} {wide_bar} {decimal_bytes:>9} of {decimal_total_bytes}, {eta} left";
        let bar = ProgressBar::new(bytes).with_message(what);
        if let Ok(style) = ProgressStyle::with_template(style) {
            bar.set_style(style);
        }
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(bar);
    }

    fn advance(&self, bytes: i64) {
        self.with(|bar| {
            if bytes >= 0 {
                bar.inc(bytes as u64);
            } else {
                bar.dec(bytes.unsigned_abs());
            }
        });
    }

    fn finish(&self) {
        self.with(ProgressBar::finish_and_clear);
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }

    fn note(&self, message: &str) {
        let message = crate::output::line(message);
        self.with(|bar| bar.suspend(|| crate::output::note(&message)));
    }
}
