//! Helpers shared by the unit tests.

/// The fixture formula: byte `i` is `(i * 31 + floor(i / 256) * 17 + floor(i / 65536) * 101) mod 256`.
pub fn sample(size: u64) -> Vec<u8> {
    (0..size)
        .map(|i| (i * 31 + (i >> 8) * 17 + (i >> 16) * 101) as u8)
        .collect()
}
