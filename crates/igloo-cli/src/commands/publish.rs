//! `publish`: files of this computer, or files that are in the bucket already.

use std::{fs, path::PathBuf};

use anyhow::{Context as _, Result, bail};
use igloo_core::{
    Client,
    bucket::{Bucket, BucketOptions, BucketPlan, BucketUrl},
    publish::{self, Details, InstanceClient, Meta, Plan, PlanOptions, Published, Target},
};
use serde::Serialize;
use serde_json::json;

use crate::cli::{MetaArgs, Publish};
use crate::context::{Context, no_version};
use crate::output::{Align, bytes, count, line, note, print, print_json, table};
use crate::progress::Bar;

/// What AWS asks for a gigabyte that leaves for the internet, in dollars: the first price band of
/// most regions.
const AWS_EGRESS: f64 = 0.09;
/// Files listed by a dry run.
const MOST_LISTED: usize = 200;

pub async fn run(ctx: &Context, args: Publish) -> Result<()> {
    no_version(&args.name)?;
    let source = source(&args.paths)?;
    let details = details(&args)?;
    details.validate()?;
    let is_bucket = matches!(source, Source::Bucket(_));
    if !is_bucket && (args.root.is_some() || args.rehash || args.bucket.endpoint.is_some()) {
        bail!("--root, --rehash and --endpoint go with an s3://bucket/prefix source");
    }

    let client = ctx.client().await?;
    let instance = ctx.instance_of(&client, &args.name, &args.instance);
    let found = match instance.await {
        Ok((instance, _)) => {
            let dataset = &args.name.dataset;
            let target = instance
                .target(Some(&client), dataset, args.private)
                .await?;
            Some((instance, target))
        }
        Err(error) if args.dry_run => {
            note(format!(
                "Comparing with nothing, as if this were the first version: {error:#}"
            ));
            None
        }
        Err(error) => return Err(error),
    };
    let work = Work {
        ctx,
        args: &args,
        client: &client,
        details,
        found,
    };
    match source {
        Source::Local(paths) => work.local(&paths).await,
        Source::Bucket(url) => work.bucket(&url).await,
    }
}

enum Source {
    Local(Vec<PathBuf>),
    Bucket(BucketUrl),
}

fn source(paths: &[String]) -> Result<Source> {
    match paths {
        [url] if url.starts_with("s3://") => Ok(Source::Bucket(url.parse()?)),
        paths if paths.iter().any(|path| path.starts_with("s3://")) => {
            bail!("give one s3://bucket/prefix, on its own")
        }
        paths => Ok(Source::Local(paths.iter().map(PathBuf::from).collect())),
    }
}

/// What `--title` and the like say.
pub fn meta(args: &MetaArgs) -> Result<Meta> {
    let read =
        |path: &PathBuf| fs::read_to_string(path).with_context(|| path.display().to_string());
    Ok(Meta {
        title: args.title.clone(),
        description: args.description.clone(),
        license: args.license.clone(),
        // `--tag ""` is how to have none.
        tags: (!args.tags.is_empty()).then(|| {
            args.tags
                .iter()
                .filter(|t| !t.is_empty())
                .cloned()
                .collect()
        }),
        readme: args.readme.as_ref().map(read).transpose()?,
    })
}

fn details(args: &Publish) -> Result<Details> {
    let meta = meta(&args.meta)?;
    Ok(Details {
        meta: (meta != Meta::default()).then_some(meta),
        note: args.note.clone(),
    })
}

struct Work<'a> {
    ctx: &'a Context,
    args: &'a Publish,
    client: &'a Client,
    details: Details,
    found: Option<(InstanceClient, Target)>,
}

/// One line of a dry run.
#[derive(Serialize)]
struct Listed<'a> {
    path: &'a str,
    size: u64,
    /// `upload`, `read` (from the bucket, to hash it) or `unchanged`.
    action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<&'a str>,
}

impl Work<'_> {
    fn previous(&self) -> Option<&igloo_core::Manifest> {
        self.found.as_ref()?.1.previous_manifest.as_ref()
    }

    async fn local(mut self, paths: &[PathBuf]) -> Result<()> {
        let options = PlanOptions {
            hidden: self.args.hidden,
        };
        let mut plan = publish::plan(paths, &options, Bar::show()).await?;
        if plan.files.is_empty() {
            bail!("there are no files to publish there");
        }
        if let Some(previous) = self.previous() {
            plan.reuse(previous);
        }
        for skipped in plan.skipped.iter().take(10) {
            note(format!(
                "Leaving out {}: {}",
                skipped.path.display(),
                skipped.reason
            ));
        }
        if plan.skipped.len() > 10 {
            note(format!("Leaving out {} more", plan.skipped.len() - 10));
        }
        if self.args.dry_run {
            let files = list_plan(&plan);
            let sum = plan.summary();
            let text = format!(
                "{}, {}: {} to upload ({}), {} unchanged",
                count(sum.files, "file"),
                bytes(sum.bytes),
                sum.upload_files,
                bytes(sum.upload_bytes),
                sum.reused_files
            );
            let same = self
                .previous()
                .is_some_and(|previous| plan.is_same_as(previous));
            return self.show_dry_run(&files, json!(sum), &text, same);
        }
        warn_about_tables(
            plan.files
                .iter()
                .map(|f| (f.entry.path.as_str(), &f.problem)),
        );
        let unchanged = self
            .previous()
            .is_some_and(|previous| plan.is_same_as(previous));
        if self.has_nothing_new(unchanged)? {
            return Ok(());
        }
        self.announce();
        let details = std::mem::take(&mut self.details);
        let (instance, target) = self.found.as_mut().context("no instance")?;
        let published = instance
            .publish_plan(Some(self.client), target, &mut plan, &details, Bar::show())
            .await?;
        self.show(&published)
    }

    async fn bucket(mut self, url: &BucketUrl) -> Result<()> {
        let options = BucketOptions {
            endpoint: self.args.bucket.endpoint.clone(),
            region: self.args.bucket.region.clone(),
        };
        let bucket = Bucket::open(&url.bucket, &options).await?;
        let known = match &self.found {
            Some((_, target)) => bucket.root_of(&target.who)?,
            None => None,
        };
        let root = match (&self.args.root, known) {
            (Some(root), Some(known)) if root.trim_matches('/') != known => {
                bail!("--root is {root:?}, but this instance's folder is {known:?}; leave it out")
            }
            (Some(root), _) => root.clone(),
            (None, Some(known)) => known,
            (None, None) => {
                let previous = self.found.as_ref().and_then(|(_, target)| target.previous);
                bucket.find_root(&url.prefix, previous).await?
            }
        };
        let rehash = self.args.rehash;
        let mut plan = BucketPlan::list(&bucket, url, &root, self.previous(), rehash).await?;
        let sum = plan.summary();
        if bucket.is_aws() {
            let price = |bytes: u64| format!("${:.2}", bytes as f64 / 1e9 * AWS_EGRESS);
            note(format!(
                "This bucket is on AWS S3, which charges about ${AWS_EGRESS} for every GB that \
                 leaves it. Reading {} to hash it costs about {} outside its region, and every \
                 full download of the dataset about {}.",
                bytes(sum.read_bytes),
                price(sum.read_bytes),
                price(sum.bytes)
            ));
        }
        if self.args.dry_run {
            let files: Vec<_> = plan
                .files
                .iter()
                .map(|file| Listed {
                    path: &file.path,
                    size: file.size,
                    action: if file.reused { "unchanged" } else { "read" },
                    problem: None,
                })
                .collect();
            let text = format!(
                "{}, {}: {} to read and hash ({}), {} unchanged. They stay where they are",
                count(sum.files, "file"),
                bytes(sum.bytes),
                sum.read_files,
                bytes(sum.read_bytes),
                sum.reused_files
            );
            let same = self
                .previous()
                .is_some_and(|previous| plan.is_same_as(previous));
            return self.show_dry_run(&files, json!(sum), &text, same);
        }
        plan.measure(&bucket, Bar::show()).await?;
        warn_about_tables(plan.files.iter().map(|f| (f.path.as_str(), &f.problem)));
        let unchanged = self
            .previous()
            .is_some_and(|previous| plan.is_same_as(previous));
        if self.has_nothing_new(unchanged)? {
            return Ok(());
        }
        self.announce();
        let details = std::mem::take(&mut self.details);
        let (instance, target) = self.found.as_mut().context("no instance")?;
        let client = Some(self.client);
        let published = instance
            .publish_bucket(
                client,
                target,
                &bucket,
                url,
                &mut plan,
                &details,
                Bar::show(),
            )
            .await?;
        self.show(&published)
    }

    /// Publishing the same files again would only make a version that says nothing.
    fn has_nothing_new(&self, unchanged: bool) -> Result<bool> {
        if !unchanged || self.args.force || self.details != Details::default() {
            return Ok(false);
        }
        let Some((_, target)) = &self.found else {
            return Ok(false);
        };
        let version = target.version.saturating_sub(1);
        if self.ctx.json {
            print_json(&json!({ "published": false, "name": target.name(), "version": version }))?;
        } else {
            print(format!(
                "Nothing changed since version {version} of {}, so there is nothing to publish.",
                target.name()
            ))?;
        }
        Ok(true)
    }

    fn announce(&self) {
        if let Some((_, target)) = &self.found
            && target.previous.is_none()
            && !target.private
        {
            note(format!(
                "Publishing {} for the first time, for everyone to read. Others may keep copies \
                 of what is public. (--private makes a dataset private.)",
                target.name()
            ));
        }
    }

    fn show_dry_run(
        &self,
        files: &[Listed],
        summary: serde_json::Value,
        text: &str,
        same: bool,
    ) -> Result<()> {
        let version = self.found.as_ref().map(|(_, target)| target.version);
        let private = self
            .found
            .as_ref()
            .map_or(self.args.private, |(_, target)| target.private);
        if self.ctx.json {
            return print_json(&json!({
                "dryRun": true,
                "name": self.args.name.to_string(),
                "version": version,
                "private": private,
                "unchanged": same,
                "summary": summary,
                "files": files,
            }));
        }
        let rows: Vec<_> = files
            .iter()
            .take(MOST_LISTED)
            .map(|file| {
                let problem = file.problem.map(|problem| format!("  ({problem})"));
                vec![
                    file.action.to_string(),
                    bytes(file.size),
                    line(&format!("{}{}", file.path, problem.unwrap_or_default())),
                ]
            })
            .collect();
        let mut out = table(&[Align::Left, Align::Right, Align::Left], &rows);
        if files.len() > MOST_LISTED {
            out += &format!(
                "… and {}\n",
                count((files.len() - MOST_LISTED) as u64, "more file")
            );
        }
        out += &format!("\n{text}.\n");
        out += &match version {
            _ if same => format!(
                "Nothing changed since the last version of {}.",
                self.args.name
            ),
            Some(version) => format!(
                "Would publish {} version {version}, {}.",
                self.args.name,
                if private {
                    "private"
                } else {
                    "for everyone to read"
                }
            ),
            None => format!("Would publish {}.", self.args.name),
        };
        print(out)
    }

    fn show(&self, published: &Published) -> Result<()> {
        if self.ctx.json {
            let mut value = json!(published);
            value["published"] = true.into();
            return print_json(&value);
        }
        let response = &published.response;
        print(line(&format!(
            "Published {} version {}{}, {} uploaded.",
            response.name,
            response.version,
            if published.private { " (private)" } else { "" },
            bytes(published.sent_bytes)
        )))?;
        print(line(&response.pinned))?;
        if published.private {
            note(format!(
                "Let people read it with `igloo share {} <handle>`.",
                response.name
            ));
        }
        Ok(())
    }
}

fn list_plan(plan: &Plan) -> Vec<Listed<'_>> {
    plan.files
        .iter()
        .map(|file| Listed {
            path: &file.entry.path,
            size: file.entry.size,
            action: if file.reused { "unchanged" } else { "upload" },
            problem: file.problem.as_deref(),
        })
        .collect()
}

fn warn_about_tables<'a>(files: impl Iterator<Item = (&'a str, &'a Option<String>)>) {
    for (path, problem) in files {
        if let Some(problem) = problem {
            note(format!(
                "{} is published as just a file: {}",
                line(path),
                line(problem)
            ));
        }
    }
}
