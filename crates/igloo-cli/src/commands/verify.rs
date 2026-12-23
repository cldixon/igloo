//! `verify`: a downloaded copy, or what every location serves.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context as _, Result, bail};
use futures::{StreamExt, TryStreamExt, stream};
use igloo_core::{
    Manifest, Name, Sha256,
    manifest::manifest_ref,
    progress::{Progress, Stage},
    publish::LOCAL_MANIFEST,
};
use serde::Serialize;
use serde_json::json;

use super::{describe, get::read_manifest};
use crate::AnswerIsNo;
use crate::cli::Verify;
use crate::context::Context;
use crate::output::{bytes, count, line, print, print_json};
use crate::progress::Bar;

pub async fn run(ctx: &Context, args: Verify) -> Result<()> {
    let dir = Path::new(&args.target);
    if args.dir.is_none() && dir.is_dir() {
        let manifest = read_manifest(dir)?.with_context(|| {
            format!(
                "{} has no {LOCAL_MANIFEST}, which `igloo get` leaves; to check it against what \
                 is published, use `igloo verify <name> --dir {0}`",
                dir.display()
            )
        })?;
        if args.remote {
            // Exactly the version this copy is of.
            let hash = Sha256::of(&fs::read(dir.join(LOCAL_MANIFEST))?);
            let name = Name::pinned(manifest.owner, manifest.dataset, hash);
            return remote(ctx, &name).await;
        }
        let hash = Sha256::of(&fs::read(dir.join(LOCAL_MANIFEST))?);
        return local(ctx, dir, manifest, hash, args.partial).await;
    }

    let name: Name = args.target.parse().with_context(|| {
        format!(
            "{} is not a directory here, nor a dataset",
            line(&args.target)
        )
    })?;
    if args.remote {
        return remote(ctx, &name).await;
    }
    let dir = args
        .dir
        .unwrap_or_else(|| PathBuf::from(name.dataset.as_str()));
    if !dir.is_dir() {
        bail!(
            "there is no copy in {}; say where it is with --dir, or use --remote to check what \
             the locations serve",
            dir.display()
        );
    }
    let dataset = ctx.client().await?.resolve_name(&name).await?;
    let manifest = dataset.manifest().clone();
    let hash = manifest_ref(dataset.manifest_bytes()).sha256;
    local(ctx, &dir, manifest, hash, args.partial).await
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Good,
    Changed,
    Missing,
}

async fn local(
    ctx: &Context,
    dir: &Path,
    manifest: Manifest,
    hash: Sha256,
    partial: bool,
) -> Result<()> {
    let progress = Bar::show();
    progress.start(Stage::Hashing, manifest.files.iter().map(|f| f.size).sum());
    let checks = manifest.files.iter().map(|file| {
        let (path, size, sha256) = (dir.join(&file.path), file.size, file.sha256);
        let progress = progress.clone();
        async move {
            let check = move || check(&path, size, sha256, &progress);
            tokio::task::spawn_blocking(check).await?
        }
    });
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get());
    let states: Result<Vec<State>> = stream::iter(checks).buffered(threads).try_collect().await;
    progress.finish();
    let states = states?;

    let files: Vec<_> = manifest.files.iter().zip(states).collect();
    let of = |state| {
        files
            .iter()
            .filter(move |(_, s)| *s == state)
            .map(|(f, _)| f)
    };
    let (good, changed) = (of(State::Good).count(), of(State::Changed).count());
    let missing = of(State::Missing).count();
    let fine = changed == 0 && (missing == 0 || (partial && good > 0));
    let name = Name::pinned(manifest.owner.clone(), manifest.dataset.clone(), hash);
    if ctx.json {
        let paths = |state| of(state).map(|file| &file.path).collect::<Vec<_>>();
        print_json(&json!({
            "verified": fine,
            "pinned": name.to_string(),
            "version": manifest.version,
            "goodFiles": good,
            "changed": paths(State::Changed),
            "missing": paths(State::Missing),
        }))?;
    } else {
        let mut text = String::new();
        for file in of(State::Changed) {
            text += &format!("CHANGED  {}\n", line(&file.path));
        }
        if !partial {
            for file in of(State::Missing) {
                text += &format!("MISSING  {}\n", line(&file.path));
            }
        }
        let good = format!("{} of {}", good, count(files.len() as u64, "file"));
        text += &if fine {
            let size: u64 = of(State::Good).map(|file| file.size).sum();
            format!(
                "Verified: {good}, {}, match version {}\n{name}",
                bytes(size),
                manifest.version
            )
        } else {
            format!(
                "Not verified: only {good} match version {}\n{name}",
                manifest.version
            )
        };
        print(text)?;
    }
    if fine { Ok(()) } else { Err(AnswerIsNo.into()) }
}

fn check(path: &Path, size: u64, sha256: Sha256, progress: &Arc<dyn Progress>) -> Result<State> {
    let state = match fs::metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => State::Missing,
        Err(error) => return Err(error).with_context(|| path.display().to_string()),
        Ok(meta) if !meta.is_file() || meta.len() != size => State::Changed,
        Ok(_) => {
            let file = fs::File::open(path).with_context(|| path.display().to_string())?;
            if Sha256::of_reader(file)? == sha256 {
                State::Good
            } else {
                State::Changed
            }
        }
    };
    progress.advance(size as i64);
    Ok(state)
}

async fn remote(ctx: &Context, name: &Name) -> Result<()> {
    let dataset = ctx.client().await?.resolve_name(name).await?;
    let reports = dataset.check_locations(Bar::show()).await?;
    let total = dataset.files().len() as u64;
    // Locations that could not even be asked have no report.
    let skipped: Vec<_> = dataset
        .problems()
        .into_iter()
        .filter(|problem| reports.iter().all(|r| r.location.url() != problem.location))
        .collect();
    let bad = reports
        .iter()
        .filter(|report| !report.problems.is_empty())
        .count()
        + skipped.len();
    let fine = bad == 0 && !reports.is_empty();
    if ctx.json {
        let problem = |p: &igloo_core::LocationProblem| {
            json!({ "file": p.what, "kind": format!("{:?}", p.kind).to_lowercase(),
                    "message": p.message })
        };
        let mut locations: Vec<_> = reports
            .iter()
            .map(|report| {
                json!({
                    "location": report.location,
                    "goodFiles": report.good_files,
                    "problems": report.problems.iter().map(problem).collect::<Vec<_>>(),
                })
            })
            .collect();
        locations.extend(skipped.iter().map(|p| {
            json!({ "location": { "url": p.location }, "goodFiles": 0, "problems": [problem(p)] })
        }));
        print_json(&json!({
            "verified": fine,
            "pinned": dataset.pinned().to_string(),
            "files": total,
            "locations": locations,
        }))?;
    } else {
        let mut text = String::new();
        for report in &reports {
            let url = line(report.location.url());
            let word = if report.problems.is_empty() {
                "GOOD"
            } else {
                "BAD "
            };
            text += &format!(
                "{word}  {url}: {} of {}\n",
                report.good_files,
                count(total, "file")
            );
            for problem in report.problems.iter().take(10) {
                text += &format!(
                    "      {}: {}\n",
                    line(&problem.what),
                    line(&problem.message)
                );
            }
            if report.problems.len() > 10 {
                text += &format!("      and {} more\n", report.problems.len() - 10);
            }
        }
        for problem in &skipped {
            text += &format!("BAD   {}\n", describe(problem));
        }
        text += &if fine {
            format!(
                "Every location serves version {} as published.",
                dataset.version().version
            )
        } else {
            format!("{} with problems.", count(bad as u64, "location"))
        };
        print(text)?;
    }
    if fine { Ok(()) } else { Err(AnswerIsNo.into()) }
}
