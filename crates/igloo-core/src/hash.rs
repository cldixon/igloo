//! Hashing and verified partial reads (spec section 3, "Hashes and partial reads").
//!
//! - [`Sha256`] is a file's identity.
//! - [`Blake3`] is the root of the file's BLAKE3 tree. The **outboard** is that tree's inner nodes,
//!   so any part of a file can be checked without the rest.
//!
//! Outboard bytes: the pre-order outboard of `bao-tree` with 64 KiB chunk groups and no length
//! prefix. For a file of `n` groups (`n = max(1, ceil(size / 65536))`) it is `n - 1` nodes of 64
//! bytes, each a left then a right 32-byte chaining value, root first, then the whole left
//! subtree, then the right one. A left subtree always covers the largest power of two of groups
//! that is smaller than the node's own. Files of one group have an empty outboard.

use std::{
    fmt,
    io::{self, Read},
    ops::Range,
    path::Path,
    str::FromStr,
    sync::{Arc, mpsc},
};

use bao_tree::{BaoTree, BlockSize, io::outboard::PreOrderMemOutboard, io::sync::outboard};
use blake3::hazmat::{HasherExt, Mode, merge_subtrees_non_root, merge_subtrees_root};
use positioned_io::ReadAt;
use serde::{Deserialize, Serialize};
use sha2::Digest;

use crate::error::{Error, Result};

/// Bytes covered by one leaf of an outboard: the smallest part of a file that can be verified.
pub const GROUP_SIZE: u64 = 64 * 1024;
const BLOCK_SIZE: BlockSize = BlockSize::from_chunk_log(6);

macro_rules! hash_type {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name([u8; 32]);

        impl $name {
            pub const fn from_bytes(bytes: [u8; 32]) -> Self {
                Self(bytes)
            }
            pub const fn as_bytes(&self) -> &[u8; 32] {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.iter().try_for_each(|b| write!(f, "{b:02x}"))
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, concat!(stringify!($name), "({})"), self)
            }
        }

        impl FromStr for $name {
            type Err = Error;
            /// Exactly 64 lowercase hex characters.
            fn from_str(s: &str) -> Result<Self> {
                parse_hex(s).map(Self).ok_or_else(|| Error::InvalidHash(s.into()))
            }
        }

        impl TryFrom<String> for $name {
            type Error = Error;
            fn try_from(s: String) -> Result<Self> {
                s.parse()
            }
        }

        impl From<$name> for String {
            fn from(hash: $name) -> String {
                hash.to_string()
            }
        }
    };
}

hash_type!(
    /// A sha256 hash, written as 64 lowercase hex characters.
    Sha256
);
hash_type!(
    /// A BLAKE3 root hash, written as 64 lowercase hex characters.
    Blake3
);

fn parse_hex(s: &str) -> Option<[u8; 32]> {
    let digit = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    if s.len() != 64 {
        return None;
    }
    let mut out = [0; 32];
    for (byte, pair) in out.iter_mut().zip(s.as_bytes().chunks_exact(2)) {
        *byte = digit(pair[0])? << 4 | digit(pair[1])?;
    }
    Some(out)
}

impl Sha256 {
    /// Hash bytes in memory.
    pub fn of(bytes: &[u8]) -> Self {
        Self(sha2::Sha256::digest(bytes).into())
    }

    /// Hash everything a reader yields.
    pub fn of_reader(mut reader: impl Read) -> io::Result<Self> {
        let mut hasher = Sha256Hasher::default();
        let mut buffer = vec![0; READ_SIZE];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => return Ok(hasher.finish()),
                Ok(n) => hasher.update(&buffer[..n]),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }
}

/// Streaming sha256, for bytes that arrive in pieces.
#[derive(Clone, Default)]
pub struct Sha256Hasher(sha2::Sha256);

impl Sha256Hasher {
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }
    pub fn finish(self) -> Sha256 {
        Sha256(self.0.finalize().into())
    }
}

/// Everything a manifest says about a file's bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileHashes {
    pub size: u64,
    pub sha256: Sha256,
    pub blake3: Blake3,
    /// Pre-order outboard, 64 KiB groups, no prefix. Empty for files of 64 KiB or less, which
    /// need none (leave `outboard` out of the manifest).
    pub outboard: Vec<u8>,
}

/// The exact size of the outboard of a file of `size` bytes.
pub const fn outboard_size(size: u64) -> u64 {
    (group_count(size) - 1) * 64
}

const fn group_count(size: u64) -> u64 {
    let groups = size.div_ceil(GROUP_SIZE);
    if groups == 0 { 1 } else { groups }
}

const READ_SIZE: usize = 1024 * 1024;

/// Hash a file in one pass. sha256 and BLAKE3 run on their own threads.
///
/// The outboard is built in memory: 1 MB for each GB of file.
pub async fn hash_file(path: impl AsRef<Path>) -> Result<FileHashes> {
    let path = path.as_ref().to_owned();
    blocking(move || {
        let file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        Ok(hash_reader(file, size)?)
    })
    .await
}

/// Hash a reader that yields exactly `size` bytes, in one pass. Fails if it yields more or fewer
/// (a file being written to while it is hashed).
pub fn hash_reader(mut reader: impl Read, size: u64) -> io::Result<FileHashes> {
    let changed = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("expected exactly {size} bytes to hash"),
        )
    };
    let ensure_end = |reader: &mut dyn Read| match io::copy(&mut reader.take(1), &mut io::sink())? {
        0 => Ok(()),
        _ => Err(changed()),
    };

    if size <= READ_SIZE as u64 {
        let mut data = Vec::with_capacity(size as usize);
        reader.by_ref().take(size).read_to_end(&mut data)?;
        if data.len() as u64 != size {
            return Err(changed());
        }
        ensure_end(&mut reader)?;
        let (blake3, outboard) = blake3_outboard(&data[..], size)?;
        return Ok(FileHashes {
            size,
            sha256: Sha256::of(&data),
            blake3,
            outboard,
        });
    }

    std::thread::scope(|scope| {
        let (sha_tx, sha_rx) = mpsc::sync_channel::<Arc<[u8]>>(4);
        let (tree_tx, tree_rx) = mpsc::sync_channel::<Arc<[u8]>>(4);
        let sha = scope.spawn(move || {
            let mut hasher = Sha256Hasher::default();
            sha_rx.iter().for_each(|block| hasher.update(&block));
            hasher.finish()
        });
        let tree = scope.spawn(move || blake3_outboard(BlockReader::new(tree_rx), size));

        let mut buffer = vec![0; READ_SIZE];
        let mut left = size;
        while left > 0 {
            let want = left.min(READ_SIZE as u64) as usize;
            reader
                .read_exact(&mut buffer[..want])
                .map_err(|e| match e.kind() {
                    io::ErrorKind::UnexpectedEof => changed(),
                    _ => e,
                })?;
            let block: Arc<[u8]> = buffer[..want].into();
            // A send only fails when its thread already failed, which the joins below report.
            if sha_tx.send(block.clone()).is_err() || tree_tx.send(block).is_err() {
                break;
            }
            left -= want as u64;
        }
        drop((sha_tx, tree_tx));
        let failed = || io::Error::other("a hashing thread failed");
        let sha256 = sha.join().map_err(|_| failed())?;
        let (blake3, outboard) = tree.join().map_err(|_| failed())??;
        ensure_end(&mut reader)?;
        Ok(FileHashes {
            size,
            sha256,
            blake3,
            outboard,
        })
    })
}

/// Read once and hand everything read to two readers: `main` decides how far to read, and `side`
/// runs on its own thread and may stop early. `None` if `side` panicked.
#[cfg(feature = "publish")]
pub(crate) fn tee<R: Read, A, B: Send>(
    reader: R,
    main: impl FnOnce(Tee<R>) -> io::Result<A>,
    side: impl FnOnce(&mut dyn Read) -> B + Send,
) -> io::Result<(A, Option<B>)> {
    std::thread::scope(|scope| {
        let (send, receive) = mpsc::sync_channel::<Arc<[u8]>>(4);
        let side = scope.spawn(move || side(&mut BlockReader::new(receive)));
        // The channel closes when `main` drops its reader.
        let result = main(Tee {
            reader,
            side: Some(send),
        });
        let side = side.join().ok();
        Ok((result?, side))
    })
}

#[cfg(feature = "publish")]
pub(crate) struct Tee<R> {
    reader: R,
    side: Option<mpsc::SyncSender<Arc<[u8]>>>,
}

#[cfg(feature = "publish")]
impl<R: Read> Read for Tee<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let n = self.reader.read(buffer)?;
        if n > 0
            && let Some(side) = &self.side
            && side.send(buffer[..n].into()).is_err()
        {
            self.side = None;
        }
        Ok(n)
    }
}

fn blake3_outboard(data: impl Read, size: u64) -> io::Result<(Blake3, Vec<u8>)> {
    let tree = BaoTree::new(size, BLOCK_SIZE);
    let bytes = usize::try_from(tree.outboard_size()).map_err(io::Error::other)?;
    let mut target = PreOrderMemOutboard {
        root: blake3::Hash::from([0; 32]),
        tree,
        data: vec![0; bytes],
    };
    let root = outboard(data, tree, &mut target)?;
    Ok((Blake3(root.into()), target.data))
}

/// Reads the blocks of a channel as one stream.
struct BlockReader {
    blocks: mpsc::Receiver<Arc<[u8]>>,
    current: Arc<[u8]>,
    used: usize,
}

impl BlockReader {
    fn new(blocks: mpsc::Receiver<Arc<[u8]>>) -> Self {
        Self {
            blocks,
            current: Arc::new([]),
            used: 0,
        }
    }
}

impl Read for BlockReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.used == self.current.len() {
            match self.blocks.recv() {
                Ok(block) => (self.current, self.used) = (block, 0),
                Err(_) => return Ok(0),
            }
        }
        let n = buffer.len().min(self.current.len() - self.used);
        buffer[..n].copy_from_slice(&self.current[self.used..self.used + n]);
        self.used += n;
        Ok(n)
    }
}

/// An outboard whose every node has been checked against the root hash.
///
/// The check hashes the whole outboard (a thousandth of the file) once; after that,
/// [`verify`](Self::verify) checks any part of the file on its own, in any order.
#[derive(Clone)]
pub struct VerifiedOutboard {
    root: Blake3,
    size: u64,
    /// Chaining value of each 64 KiB group. For a single group, the root hash itself.
    groups: Vec<[u8; 32]>,
}

impl fmt::Debug for VerifiedOutboard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "VerifiedOutboard({}, {} bytes)", self.root, self.size)
    }
}

impl VerifiedOutboard {
    /// Check `outboard` against the root hash of a file of `size` bytes.
    pub fn new(root: Blake3, size: u64, outboard: &[u8]) -> Result<Self> {
        let bad = |reason: &str| Err(Error::verification(format!("outboard {root}"), reason));
        if outboard.len() as u64 != outboard_size(size) {
            return bad("it has the wrong size");
        }
        if size == 0 && root.0 != *blake3::hash(b"").as_bytes() {
            return bad("the root hash is not that of an empty file");
        }
        let count = group_count(size);
        let mut groups = Vec::with_capacity(outboard.len() / 64 + 1);
        let mut nodes = outboard.chunks_exact(64);
        if !walk(&mut nodes, root.0, count, true, &mut groups) {
            return bad("a node does not match the root hash");
        }
        Ok(Self { root, size, groups })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// The smallest verifiable range that covers `range`: whole 64 KiB groups, cut at the end of
    /// the file.
    pub fn align(&self, range: Range<u64>) -> Range<u64> {
        align_to_groups(range, self.size)
    }

    /// Check bytes read from `offset`. They must cover whole groups: `offset` a multiple of
    /// [`GROUP_SIZE`], and the end too unless it is the end of the file (see [`align`](Self::align)).
    pub fn verify(&self, offset: u64, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let end = offset
            .checked_add(bytes.len() as u64)
            .filter(|end| *end <= self.size);
        let aligned = offset.is_multiple_of(GROUP_SIZE)
            && end.is_some_and(|end| end == self.size || end.is_multiple_of(GROUP_SIZE));
        if !aligned {
            return Err(Error::verification(
                format!("bytes at {offset}"),
                "they do not cover whole 64 KiB groups of the file",
            ));
        }
        for (n, group) in bytes.chunks(GROUP_SIZE as usize).enumerate() {
            let start = offset + n as u64 * GROUP_SIZE;
            let actual = if self.groups.len() == 1 {
                *blake3::hash(group).as_bytes()
            } else {
                blake3::Hasher::new()
                    .set_input_offset(start)
                    .update(group)
                    .finalize_non_root()
            };
            if self.groups[(start / GROUP_SIZE) as usize] != actual {
                return Err(Error::verification(
                    format!("bytes {start}..{}", start + group.len() as u64),
                    format!("they do not match the file's BLAKE3 hash {}", self.root),
                ));
            }
        }
        Ok(())
    }
}

pub(crate) fn align_to_groups(range: Range<u64>, size: u64) -> Range<u64> {
    if range.start >= range.end {
        return range.start..range.start;
    }
    let start = range.start / GROUP_SIZE * GROUP_SIZE;
    start
        ..range
            .end
            .checked_next_multiple_of(GROUP_SIZE)
            .map_or(size, |end| end.min(size))
}

/// Walk a pre-order outboard, checking each node against the value its parent gave it.
fn walk<'a>(
    nodes: &mut impl Iterator<Item = &'a [u8]>,
    expected: [u8; 32],
    count: u64,
    is_root: bool,
    groups: &mut Vec<[u8; 32]>,
) -> bool {
    if count == 1 {
        groups.push(expected);
        return true;
    }
    let Some((left, right)) = nodes.next().and_then(|node| {
        let (left, right) = node.split_at_checked(32)?;
        Some((left.try_into().ok()?, right.try_into().ok()?))
    }) else {
        return false;
    };
    let actual = if is_root {
        *merge_subtrees_root(&left, &right, Mode::Hash).as_bytes()
    } else {
        merge_subtrees_non_root(&left, &right, Mode::Hash)
    };
    let left_count = count.next_power_of_two() / 2;
    actual == expected
        && walk(nodes, left, left_count, false, groups)
        && walk(nodes, right, count - left_count, false, groups)
}

/// Read `range` of a file and return its bytes only if they are verified against the file's root
/// hash. `outboard` and `data` are untrusted.
///
/// For many reads of one file, keep a [`VerifiedOutboard`] instead.
pub fn read_verified_range(
    root: Blake3,
    size: u64,
    outboard: &impl ReadAt,
    data: &impl ReadAt,
    range: Range<u64>,
) -> Result<Vec<u8>> {
    if range.start > range.end || range.end > size {
        return Err(Error::InvalidRange {
            start: range.start,
            end: range.end,
            size,
        });
    }
    let too_big = |_| Error::Unsupported("the range does not fit in memory".into());
    let mut nodes = vec![0; usize::try_from(outboard_size(size)).map_err(too_big)?];
    outboard.read_exact_at(0, &mut nodes)?;
    let outboard = VerifiedOutboard::new(root, size, &nodes)?;

    let aligned = outboard.align(range.clone());
    let mut bytes = vec![0; usize::try_from(aligned.end - aligned.start).map_err(too_big)?];
    data.read_exact_at(aligned.start, &mut bytes)?;
    outboard.verify(aligned.start, &bytes)?;
    bytes.truncate((range.end - aligned.start) as usize);
    bytes.drain(..(range.start - aligned.start) as usize);
    Ok(bytes)
}

/// Run blocking work off the async threads.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| Error::Io(io::Error::other(format!("a background task failed: {e}"))))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::sample;

    #[derive(Deserialize)]
    struct Case {
        size: u64,
        sha256: Sha256,
        blake3: Blake3,
        outboard: Side,
    }
    #[derive(Deserialize)]
    struct Side {
        sha256: Sha256,
        size: u64,
    }

    #[test]
    fn shared_fixtures() {
        #[derive(Deserialize)]
        struct Fixtures {
            cases: Vec<Case>,
        }
        let fixtures: Fixtures =
            serde_json::from_str(include_str!("../../../spec/fixtures/hashing/hashes.json"))
                .unwrap();
        assert!(fixtures.cases.len() >= 5);
        for case in fixtures.cases {
            let data = sample(case.size);
            let hashes = hash_reader(&data[..], case.size).unwrap();
            assert_eq!(hashes.sha256, case.sha256, "{}", case.size);
            assert_eq!(hashes.blake3, case.blake3, "{}", case.size);
            assert_eq!(
                hashes.outboard.len() as u64,
                case.outboard.size,
                "{}",
                case.size
            );
            assert_eq!(outboard_size(case.size), case.outboard.size);
            assert_eq!(
                Sha256::of(&hashes.outboard),
                case.outboard.sha256,
                "{}",
                case.size
            );
        }
    }

    /// Prints the fixture file. Only for making it: `cargo test print_fixtures -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn print_fixtures() {
        for size in SIZES {
            let h = hash_reader(&sample(size)[..], size).unwrap();
            println!(
                "    {{ \"size\": {size}, \"sha256\": \"{}\", \"blake3\": \"{}\",\n      \"outboard\": {{ \"size\": {}, \"sha256\": \"{}\" }} }},",
                h.sha256,
                h.blake3,
                h.outboard.len(),
                Sha256::of(&h.outboard)
            );
        }
    }

    const SIZES: [u64; 9] = [
        0, 1, 1024, 65_535, 65_536, 65_537, 196_608, 1_048_576, 1_050_001,
    ];

    #[test]
    fn agrees_with_blake3_and_bao_tree() {
        use bao_tree::io::{
            outboard::PreOrderOutboard, round_up_to_chunks, sync::encode_ranges_validated,
        };
        for size in SIZES.into_iter().chain([3_000_000]) {
            let data = sample(size);
            let hashes = hash_reader(&data[..], size).unwrap();
            assert_eq!(hashes.blake3.0, *blake3::hash(&data).as_bytes());
            let reference = PreOrderMemOutboard::create(&data, BLOCK_SIZE);
            assert_eq!(hashes.outboard, reference.data);
            // bao-tree's own reader accepts what we write.
            let theirs = PreOrderOutboard {
                root: hashes.blake3.0.into(),
                tree: BaoTree::new(size, BLOCK_SIZE),
                data: &hashes.outboard[..],
            };
            let all = round_up_to_chunks(&bao_tree::ByteRanges::from(0..size));
            encode_ranges_validated(&data[..], &theirs, &all, io::sink()).unwrap();
        }
    }

    #[test]
    fn reads_any_range() {
        for size in SIZES {
            let data = sample(size);
            let h = hash_reader(&data[..], size).unwrap();
            for (start, end) in [
                (0, 0),
                (0, 1),
                (0, size),
                (size / 2, size),
                (size, size),
                (65_535, 65_537),
                (65_536, 131_072),
                (size.saturating_sub(1), size),
            ] {
                if start > end || end > size {
                    continue;
                }
                let read =
                    read_verified_range(h.blake3, size, &&h.outboard[..], &&data[..], start..end)
                        .unwrap();
                assert_eq!(
                    read,
                    data[start as usize..end as usize],
                    "{size} {start}..{end}"
                );
            }
            for bad in [0..size + 1, u64::MAX - 1..u64::MAX] {
                assert!(matches!(
                    read_verified_range(h.blake3, size, &&h.outboard[..], &&data[..], bad),
                    Err(Error::InvalidRange { .. })
                ));
            }
        }
    }

    #[test]
    fn any_corrupt_byte_fails() {
        let size = 1_050_001;
        let data = sample(size);
        let h = hash_reader(&data[..], size).unwrap();
        for at in [0, 65_535, 65_536, 700_000, size - 1] {
            let mut bad = data.clone();
            bad[at as usize] ^= 1;
            let read =
                |range| read_verified_range(h.blake3, size, &&h.outboard[..], &&bad[..], range);
            assert!(
                matches!(read(at..at + 1), Err(Error::Verification { .. })),
                "{at}"
            );
            // Only the group that holds the byte is affected.
            let elsewhere = if at < 200_000 { 400_000 } else { 0 };
            assert!(read(elsewhere..elsewhere + 10).is_ok());
        }
        for at in 0..h.outboard.len() {
            let mut bad = h.outboard.clone();
            bad[at] ^= 0x80;
            assert!(
                VerifiedOutboard::new(h.blake3, size, &bad).is_err(),
                "outboard byte {at}"
            );
        }
        assert!(VerifiedOutboard::new(h.blake3, size, &h.outboard[64..]).is_err());
        assert!(VerifiedOutboard::new(h.blake3, size - 65_536, &h.outboard[..960]).is_err());
        let wrong_root = Blake3::from_bytes([7; 32]);
        assert!(VerifiedOutboard::new(wrong_root, size, &h.outboard).is_err());
    }

    #[test]
    fn verify_needs_whole_groups() {
        let data = sample(200_000);
        let h = hash_reader(&data[..], 200_000).unwrap();
        let outboard = VerifiedOutboard::new(h.blake3, 200_000, &h.outboard).unwrap();
        assert!(outboard.verify(0, &data[..65_536]).is_ok());
        assert!(outboard.verify(1, &data[1..65_536]).is_err());
        assert!(outboard.verify(0, &data[..65_535]).is_err());
        assert!(outboard.verify(196_608, &data[196_608..]).is_ok());
        assert!(outboard.verify(u64::MAX - 5, &data[..100]).is_err());
    }

    #[test]
    fn size_must_match() {
        for size in [10, 3_000_000] {
            let data = sample(size);
            assert!(hash_reader(&data[..], size + 1).is_err());
            assert!(hash_reader(&data[..], size - 1).is_err());
        }
    }
}
