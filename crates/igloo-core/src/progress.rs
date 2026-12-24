//! Following transfers.

/// Told how a download or upload is getting on. Calls come from several tasks at once.
pub trait Progress: Send + Sync {
    /// `bytes` in all are about to be transferred.
    fn start(&self, bytes: u64);
    /// Bytes that got there. Negative when some have to be sent again.
    fn advance(&self, bytes: i64);
    fn finish(&self) {}
}

/// Shows nothing.
impl Progress for () {
    fn start(&self, _: u64) {}
    fn advance(&self, _: i64) {}
}
