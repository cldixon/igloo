//! How long work tells whoever started it how far it is.

/// What is being done.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Stage {
    /// Reading local or stored files to hash and measure them.
    Hashing,
    Uploading,
    /// Copying to a mirror, or checking what a location serves.
    Downloading,
}

/// Receives progress. Every method may be called from any thread. `()` ignores it all.
pub trait Progress: Send + Sync {
    /// A stage begins. `bytes` is how many it will go through.
    fn start(&self, stage: Stage, bytes: u64) {
        let _ = (stage, bytes);
    }
    /// So many bytes further. Negative when a failed attempt starts over.
    fn advance(&self, bytes: i64) {
        let _ = bytes;
    }
    /// The stage is over.
    fn finish(&self) {}
    /// Something worth telling, such as a retry.
    fn note(&self, message: &str) {
        let _ = message;
    }
}

impl Progress for () {}
