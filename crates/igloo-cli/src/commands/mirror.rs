//! `mirror`: a copy of a dataset in another bucket.

use anyhow::Result;
use igloo_core::bucket::{self, Bucket, BucketOptions};
use serde_json::json;

use super::{plain_name, warn_about_locations};
use crate::cli::Mirror;
use crate::context::Context;
use crate::output::{bytes, count, print, print_json};
use crate::progress::Bar;

pub async fn run(ctx: &Context, args: Mirror) -> Result<()> {
    let client = ctx.client_with(false).await?;
    let dataset = client.resolve_name(&args.name).await?;
    let options = BucketOptions {
        endpoint: args.bucket.endpoint,
        region: args.bucket.region,
    };
    let bucket = Bucket::open(&args.to.bucket, &options).await?;
    let result = bucket::mirror(&dataset, &bucket, &args.to.prefix, Bar::show()).await;
    warn_about_locations(&dataset);
    let done = result?;

    let public_url = args
        .public_url
        .as_deref()
        .map(|url| url.trim_end_matches('/'));
    if ctx.json {
        return print_json(&json!({
            "name": plain_name(&dataset),
            "pinned": dataset.pinned().to_string(),
            "to": args.to.to_string(),
            "copied": done,
            "location": public_url.map(|url| json!({ "type": "https", "url": url })),
        }));
    }
    let name = plain_name(&dataset);
    let mut text = format!(
        "Copied {} ({}) of {name} version {} to {}, verified. {} already there.\n\n",
        count(done.copied_files, "file"),
        bytes(done.copied_bytes),
        dataset.version().version,
        args.to,
        count(done.present_files, "file"),
    );
    if dataset.is_private() {
        text += "This dataset is private. Keep the bucket private too: do not let it be read by \
                 everyone, and do not add it as a location.";
    } else {
        let url = public_url.map_or("https://<the bucket's public address>".into(), String::from);
        text += &format!(
            "To let people read from it, make {} publicly readable. Then its owner opens {name} in \
             the instance's console and adds this location:\n\n    {url}\n\n\
             Check it afterwards with `igloo verify {name} --remote`. Run this command again after \
             every new version.",
            args.to
        );
    }
    print(text)
}
