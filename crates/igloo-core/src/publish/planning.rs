//! Finding, hashing and measuring local files.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use futures::{StreamExt, TryStreamExt, stream};
use parquet::file::metadata::ParquetMetaDataReader;
use positioned_io::ReadAt;

use super::measure::{self, Measured};
use crate::error::{Error, Result};
use crate::hash::{FileHashes, blocking};
use crate::manifest::{
    FORMAT_VERSION, FileEntry, Format, Manifest, OutboardRef, blob_key, check_path, outboard_key,
};
use crate::name::{Did, Slug};
use crate::progress::{Progress, Stage};
use crate::record::Timestamp;

/// Which files to leave out, in the syntax of `.gitignore`. May be in any directory.
pub const IGNORE_FILE: &str = ".iglooignore";
/// The copy of the manifest that a download may leave beside its files. Never published.
pub const LOCAL_MANIFEST: &str = ".igloo-manifest.json";

/// How to look for files.
#[derive(Debug, Clone, Default)]
pub struct PlanOptions {
    /// Include files and directories whose name starts with a dot.
    pub hidden: bool,
}

/// One file about to be published.
#[derive(Debug, Clone)]
pub struct PlannedFile {
    pub entry: FileEntry,
    /// Where it is on this machine.
    pub source: PathBuf,
    /// To upload next to the file. Empty for small files, and when the bucket has it already.
    pub outboard: Vec<u8>,
    /// An earlier version has the same file, so there is nothing to upload.
    pub reused: bool,
    /// Why a file that looked like a table is published as just a file.
    pub problem: Option<String>,
    pub(crate) stamp: Stamp,
}

/// Something in the directory that will not be published.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
    pub path: PathBuf,
    pub reason: &'static str,
}

/// What a version will consist of.
#[derive(Debug, Clone, Default)]
pub struct Plan {
    /// Sorted by path.
    pub files: Vec<PlannedFile>,
    pub skipped: Vec<Skipped>,
}

/// Totals of a [`Plan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSummary {
    pub files: u64,
    pub bytes: u64,
    /// Files whose bytes are new. Two files with the same contents are uploaded once.
    pub upload_files: u64,
    pub upload_bytes: u64,
    pub reused_files: u64,
    pub reused_bytes: u64,
}

/// Enough to notice that a file changed after it was hashed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Stamp {
    size: u64,
    modified: Option<SystemTime>,
}

impl Stamp {
    fn of(meta: &fs::Metadata) -> Self {
        Self {
            size: meta.len(),
            modified: meta.modified().ok(),
        }
    }

    pub fn check(&self, path: &Path) -> Result<()> {
        if fs::metadata(path).is_ok_and(|meta| Self::of(&meta) == *self) {
            Ok(())
        } else {
            Err(Error::verification(
                path.display().to_string(),
                "it changed while it was being published; run the command again",
            ))
        }
    }
}

/// Find, hash and measure files. Uploads nothing.
///
/// One directory is published as it is: `data/2026/a.csv` in `data` becomes `2026/a.csv`. With
/// several paths, files go by their name and directories keep theirs. Hidden files, symbolic links
/// and whatever a `.iglooignore` lists are left out.
pub async fn plan(
    paths: &[PathBuf],
    options: &PlanOptions,
    progress: Arc<dyn Progress>,
) -> Result<Plan> {
    let (paths, options) = (paths.to_vec(), options.clone());
    let (found, skipped) = blocking(move || find(&paths, &options)).await?;
    progress.start(Stage::Hashing, found.iter().map(|f| f.stamp.size).sum());
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get());
    let files = found.into_iter().map(|file| {
        let progress = progress.clone();
        blocking(move || examine(file, &*progress))
    });
    let result: Result<Vec<_>> = stream::iter(files)
        .buffered(threads.div_ceil(2).min(8))
        .try_collect()
        .await;
    progress.finish();
    Ok(Plan {
        files: result?,
        skipped,
    })
}

struct Found {
    path: String,
    source: PathBuf,
    stamp: Stamp,
}

fn find(paths: &[PathBuf], options: &PlanOptions) -> Result<(Vec<Found>, Vec<Skipped>)> {
    let (mut found, mut skipped) = (Vec::new(), Vec::new());
    for root in paths {
        let meta = fs::metadata(root)
            .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", root.display())))?;
        let name = || -> Result<String> {
            let full = fs::canonicalize(root)?;
            let name = full
                .file_name()
                .ok_or_else(|| Error::Unsupported(format!("{} has no name", root.display())))?;
            text(Path::new(name))
        };
        if meta.is_file() {
            // The name as given: a link chosen by hand is published under its own name.
            let path = match root.file_name() {
                Some(name) => text(Path::new(name))?,
                None => name()?,
            };
            found.push(Found {
                path,
                source: root.clone(),
                stamp: Stamp::of(&meta),
            });
            continue;
        }
        let prefix = if paths.len() > 1 {
            format!("{}/", name()?)
        } else {
            String::new()
        };
        walk(root, &prefix, options, &mut found, &mut skipped)?;
    }
    found.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    if let Some(pair) = found.windows(2).find(|pair| pair[0].path == pair[1].path) {
        return Err(Error::Unsupported(format!(
            "{} and {} would both be published as {:?}",
            pair[0].source.display(),
            pair[1].source.display(),
            pair[0].path
        )));
    }
    if found.is_empty() {
        return Err(Error::Unsupported("there are no files to publish".into()));
    }
    for file in &found {
        check_path(&file.path).map_err(|e| {
            Error::Unsupported(format!("cannot publish {:?}: its path {e}", file.path))
        })?;
    }
    Ok((found, skipped))
}

fn walk(
    root: &Path,
    prefix: &str,
    options: &PlanOptions,
    found: &mut Vec<Found>,
    skipped: &mut Vec<Skipped>,
) -> Result<()> {
    let walk = ignore::WalkBuilder::new(root)
        // Only our own ignore files count: what is in a .gitignore is often exactly the data.
        .standard_filters(false)
        .hidden(!options.hidden)
        .add_custom_ignore_filename(IGNORE_FILE)
        .build();
    for entry in walk {
        let entry = entry.map_err(io::Error::other)?;
        let kind = entry.file_type();
        if kind.is_some_and(|kind| kind.is_dir()) {
            continue;
        }
        let name = entry.file_name();
        if name == IGNORE_FILE || name == LOCAL_MANIFEST {
            continue;
        }
        if !kind.is_some_and(|kind| kind.is_file()) {
            // Following links could publish files from anywhere on the computer.
            let link = kind.is_some_and(|kind| kind.is_symlink());
            skipped.push(Skipped {
                path: entry.path().into(),
                reason: if link {
                    "a symbolic link"
                } else {
                    "not a file"
                },
            });
            continue;
        }
        let relative = entry.path().strip_prefix(root).unwrap_or(entry.path());
        found.push(Found {
            path: format!("{prefix}{}", text(relative)?),
            stamp: Stamp::of(&entry.metadata().map_err(io::Error::other)?),
            source: entry.path().into(),
        });
    }
    Ok(())
}

/// A relative path with `/` between its parts.
fn text(path: &Path) -> Result<String> {
    let parts: Option<Vec<_>> = path.iter().map(|part| part.to_str()).collect();
    parts.map(|parts| parts.join("/")).ok_or_else(|| {
        Error::Unsupported(format!(
            "cannot publish {}: its name is not Unicode",
            path.display()
        ))
    })
}

struct Counted<'a, R>(R, &'a dyn Progress);

impl<R: Read> Read for Counted<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buffer)?;
        self.1.advance(n as i64);
        Ok(n)
    }
}

fn examine(found: Found, progress: &dyn Progress) -> Result<PlannedFile> {
    let named = |e: io::Error| io::Error::new(e.kind(), format!("{}: {e}", found.source.display()));
    let file = File::open(&found.source).map_err(named)?;
    let mut head = [0; 8];
    let n = file.read_at(0, &mut head).map_err(named)?;
    let format = measure::detect(&found.path, &head[..n]);
    let reader = Counted(&file, progress);
    let hashed = measure::hash_and_measure(reader, found.stamp.size, format);
    let changed = found.stamp.check(&found.source);
    let (hashes, mut measured) = hashed.map_err(|e| match changed {
        Err(_) => found.stamp.check(&found.source).unwrap_err(),
        Ok(()) => named(e).into(),
    })?;
    found.stamp.check(&found.source)?;
    if format == Some(Format::Parquet) {
        measured = match ParquetMetaDataReader::new().parse_and_finish(&file) {
            Ok(metadata) => measure::parquet(&metadata),
            Err(error) => Measured::just_a_file(Format::Parquet, error),
        };
    }
    let key = blob_key(&hashes.sha256);
    let (entry, outboard) = entry(found.path, key, hashes, &measured);
    Ok(PlannedFile {
        entry,
        source: found.source,
        outboard,
        reused: false,
        problem: measured.problem,
        stamp: found.stamp,
    })
}

/// The manifest entry of a file that was hashed and measured, and its outboard.
pub(crate) fn entry(
    path: String,
    key: String,
    hashes: FileHashes,
    measured: &Measured,
) -> (FileEntry, Vec<u8>) {
    let entry = FileEntry {
        path,
        key,
        size: hashes.size,
        sha256: hashes.sha256,
        blake3: Some(hashes.blake3),
        outboard: (!hashes.outboard.is_empty()).then(|| OutboardRef {
            key: outboard_key(&hashes.blake3),
            size: hashes.outboard.len() as u64,
        }),
        format: measured.format,
        rows: measured.rows,
        schema: measured.schema.clone(),
    };
    (entry, hashes.outboard)
}

pub(crate) fn manifest<'a>(
    owner: &Did,
    dataset: &Slug,
    version: u64,
    created_at: Timestamp,
    files: impl Iterator<Item = &'a FileEntry>,
) -> Manifest {
    Manifest {
        igloo: FORMAT_VERSION,
        owner: owner.clone(),
        dataset: dataset.clone(),
        version,
        created_at,
        files: files.cloned().collect(),
    }
}

/// Whether two versions have the same files.
pub(crate) fn same_files<'a>(
    files: impl ExactSizeIterator<Item = &'a FileEntry>,
    previous: &Manifest,
) -> bool {
    files.len() == previous.files.len()
        && files
            .zip(&previous.files)
            .all(|(a, b)| a.path == b.path && a.sha256 == b.sha256)
}

impl Plan {
    /// Point at the objects an earlier version already has for the same contents.
    pub fn reuse(&mut self, previous: &Manifest) {
        let known: HashMap<_, _> = previous.files.iter().map(|f| (f.sha256, f)).collect();
        for file in &mut self.files {
            let Some(old) = known.get(&file.entry.sha256) else {
                continue;
            };
            if old.size != file.entry.size {
                continue;
            }
            file.reused = true;
            file.entry.key = old.key.clone();
            // Keep ours when theirs is missing or unusable: it is new, and will be uploaded.
            if let Some((root, outboard)) = old.partial()
                && file.entry.blake3 == Some(root)
            {
                file.entry.outboard = Some(outboard.clone());
                file.outboard = Vec::new();
            }
        }
    }

    pub fn manifest(&self, owner: &Did, dataset: &Slug, version: u64) -> Manifest {
        let files = self.files.iter().map(|file| &file.entry);
        manifest(owner, dataset, version, Timestamp::now(), files)
    }

    /// Whether this is exactly what `previous` already is: publishing it would add nothing.
    pub fn is_same_as(&self, previous: &Manifest) -> bool {
        same_files(self.files.iter().map(|file| &file.entry), previous)
    }

    pub fn summary(&self) -> PlanSummary {
        let mut summary = PlanSummary::default();
        let mut seen = HashSet::new();
        for file in &self.files {
            let size = file.entry.size;
            summary.files += 1;
            summary.bytes += size;
            if file.reused {
                summary.reused_files += 1;
                summary.reused_bytes += size;
            } else if seen.insert(file.entry.sha256) {
                summary.upload_files += 1;
                summary.upload_bytes += size;
            }
        }
        summary
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::sample;

    async fn planned(paths: &[PathBuf]) -> Result<Plan> {
        plan(paths, &PlanOptions::default(), Arc::new(())).await
    }

    fn paths(plan: &Plan) -> Vec<&str> {
        plan.files.iter().map(|f| f.entry.path.as_str()).collect()
    }

    #[tokio::test]
    async fn walks_hashes_and_measures() {
        let dir = tempfile::tempdir().unwrap();
        let write = |path: &str, bytes: &[u8]| {
            let path = dir.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        };
        write("2026/flows.csv", b"site,flow\na,1\nb,2\n");
        write("big.bin", &sample(200_000));
        write("bad.csv", b"a,b\n1\n");
        write(".env", b"SECRET=1");
        write(".git/config", b"");
        write(LOCAL_MANIFEST, b"{}");
        write("tmp/x.log", b"");
        write("keep.log", b"kept");
        write(IGNORE_FILE, b"*.log\n!/keep.log\n");
        // Data is often ignored by git, which must not matter.
        write(".gitignore", b"*.csv\n");
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/passwd", dir.path().join("link")).unwrap();

        let root = dir.path().to_path_buf();
        let mut plan = planned(std::slice::from_ref(&root)).await.unwrap();
        assert_eq!(
            paths(&plan),
            ["2026/flows.csv", "bad.csv", "big.bin", "keep.log"]
        );
        if cfg!(unix) {
            assert_eq!(plan.skipped[0].reason, "a symbolic link");
        }
        let flows = &plan.files[0];
        assert_eq!(
            (flows.entry.format, flows.entry.rows),
            (Some(Format::Csv), Some(2))
        );
        assert_eq!(flows.entry.key, blob_key(&flows.entry.sha256));
        assert!(plan.files[1].entry.format.is_none() && plan.files[1].problem.is_some());
        let big = &plan.files[2];
        assert_eq!(
            big.entry.outboard.as_ref().unwrap().size,
            big.outboard.len() as u64
        );

        let owner = "did:web:a.com".parse().unwrap();
        let slug = "usbr".parse().unwrap();
        let mut previous = plan.manifest(&owner, &slug, 1);
        previous.validate().unwrap();
        assert!(plan.is_same_as(&previous));
        // The earlier version had this file somewhere else, and one that is gone.
        previous.files[2].key = "exports/big.bin".into();
        previous.files.remove(3);
        plan.reuse(&previous);
        assert!(!plan.is_same_as(&previous));
        assert_eq!(plan.files[2].entry.key, "exports/big.bin");
        assert!(plan.files[2].outboard.is_empty());
        let summary = plan.summary();
        assert_eq!((summary.reused_files, summary.upload_files), (3, 1));

        let both = [root.join("big.bin"), root.join("2026")];
        assert_eq!(
            paths(&planned(&both).await.unwrap()),
            ["2026/flows.csv", "big.bin"]
        );
        let twice = [root.join("big.bin"), root.join("big.bin")];
        assert!(planned(&twice).await.is_err());
        assert!(planned(&[root.join("nope")]).await.is_err());
        assert!(planned(&[root.join("tmp/none")]).await.is_err());
    }

    #[test]
    fn a_changed_file_is_noticed() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let stamp = Stamp::of(&fs::metadata(file.path()).unwrap());
        stamp.check(file.path()).unwrap();
        fs::write(file.path(), "more").unwrap();
        assert!(stamp.check(file.path()).is_err());
    }
}
