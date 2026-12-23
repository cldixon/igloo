//! `get`: download, without losing work.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use anyhow::{Context as _, Result, bail};
use igloo_core::{Manifest, Sha256, publish::LOCAL_MANIFEST};
use serde_json::json;

use super::{plain_name, warn_about_locations};
use crate::cli::Get;
use crate::context::Context;
use crate::output::{bytes, count, line, note, print, print_json};
use crate::progress::Bar;

pub async fn run(ctx: &Context, args: Get) -> Result<()> {
    // The files go to a directory of the user's; a second copy in the cache would be waste.
    let client = ctx.client_with(false).await?;
    let dataset = client.resolve_name(&args.name).await?;
    let dir = args
        .output
        .unwrap_or_else(|| PathBuf::from(args.name.dataset.as_str()));
    let paths: Vec<&str> = if args.files.is_empty() {
        dataset
            .files()
            .iter()
            .map(|file| file.path.as_str())
            .collect()
    } else {
        for path in &args.files {
            dataset.open(path)?;
        }
        args.files.iter().map(String::as_str).collect()
    };

    let earlier = read_manifest(&dir)?;
    if !args.force {
        let (local, manifest, earlier) = (dir.clone(), dataset.manifest().clone(), earlier.clone());
        let wanted: Vec<_> = paths.iter().map(|path| path.to_string()).collect();
        let changed = tokio::task::spawn_blocking(move || {
            changed_files(&local, &wanted, &manifest, earlier.as_ref())
        });
        let changed = changed.await??;
        if !changed.is_empty() {
            let list: Vec<_> = changed.iter().take(5).map(|path| line(path)).collect();
            bail!(
                "{} in {} would be overwritten, and did not come from this dataset or were \
                 changed since: {}{}. Use another directory with -o, or --force",
                count(changed.len() as u64, "file"),
                dir.display(),
                list.join(", "),
                if changed.len() > list.len() {
                    ", …"
                } else {
                    ""
                }
            );
        }
    }

    let result = dataset.fetch(&paths, &dir, Bar::show()).await;
    // Also useful when it failed: they say why.
    warn_about_locations(&dataset);
    let written = result?;
    write_manifest(&dir, dataset.manifest_bytes())?;

    let total = paths
        .iter()
        .filter_map(|path| dataset.manifest().file(path));
    let total: u64 = total.map(|file| file.size).sum();
    if ctx.json {
        return print_json(&json!({
            "name": plain_name(&dataset),
            "pinned": dataset.pinned().to_string(),
            "version": dataset.version().version,
            "directory": dir,
            "files": written,
            "bytes": total,
        }));
    }
    print(format!(
        "{} version {}: {}, {}, verified, in {}",
        plain_name(&dataset),
        dataset.version().version,
        count(written.len() as u64, "file"),
        bytes(total),
        dir.display()
    ))?;
    if let Some(earlier) = earlier.filter(|_| args.files.is_empty()) {
        let gone: Vec<_> = earlier
            .files
            .iter()
            .filter(|file| dataset.manifest().file(&file.path).is_none())
            .filter(|file| dir.join(&file.path).exists())
            .map(|file| line(&file.path))
            .collect();
        if !gone.is_empty() {
            note(format!(
                "Left from version {}, and not in this one: {}",
                earlier.version,
                gone.join(", ")
            ));
        }
    }
    Ok(())
}

/// The manifest that an earlier `get` left in a directory.
pub fn read_manifest(dir: &Path) -> Result<Option<Manifest>> {
    let path = dir.join(LOCAL_MANIFEST);
    match fs::read(&path) {
        Ok(bytes) => Manifest::parse(&bytes)
            .map(Some)
            .with_context(|| path.display().to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| path.display().to_string()),
    }
}

fn write_manifest(dir: &Path, bytes: &[u8]) -> Result<()> {
    fs::create_dir_all(dir)?;
    let mut file = tempfile::Builder::new()
        .prefix(".igloo-")
        .tempfile_in(dir)?;
    file.write_all(bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o644))?;
    }
    file.persist(dir.join(LOCAL_MANIFEST))?;
    Ok(())
}

/// Files that a download would replace although nobody could get them back: neither what is about
/// to be written nor what an earlier download put there.
fn changed_files(
    dir: &Path,
    paths: &[String],
    new: &Manifest,
    earlier: Option<&Manifest>,
) -> Result<Vec<String>> {
    let mut changed = Vec::new();
    for path in paths {
        let local = dir.join(path);
        let Ok(meta) = fs::metadata(&local) else {
            continue;
        };
        let known = [Some(new), earlier].into_iter().flatten();
        let known: Vec<_> = known
            .filter_map(|manifest| manifest.file(path))
            .filter(|file| file.size == meta.len())
            .collect();
        let same = !known.is_empty() && meta.is_file() && {
            let hash = Sha256::of_reader(fs::File::open(&local)?)?;
            known.iter().any(|file| file.sha256 == hash)
        };
        if !same {
            changed.push(path.clone());
        }
    }
    Ok(changed)
}
