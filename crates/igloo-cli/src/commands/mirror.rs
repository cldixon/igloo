//! `mirror`: a copy of a dataset in another bucket.

use anyhow::{Context as _, Result, bail};
use igloo_core::{
    bucket::{self, Bucket, BucketOptions},
    publish::LocationsRequest,
    record::Location,
};
use serde_json::json;

use super::{plain_name, warn_about_locations};
use crate::cli::Mirror;
use crate::context::Context;
use crate::output::{bytes, count, print, print_json};
use crate::progress::Bar;

pub async fn run(ctx: &Context, args: Mirror) -> Result<()> {
    let client = ctx.client_with(false).await?;
    // Before copying anything, so that a missing token does not come as a surprise afterwards.
    let instance = if args.add_location {
        let found = ctx.instance_of(&client, &args.name, &args.instance).await?;
        Some(found.0)
    } else {
        None
    };
    let dataset = client.resolve_name(&args.name).await?;
    if args.add_location && dataset.is_private() {
        bail!(
            "{} is private, so it cannot have a public location",
            args.name
        );
    }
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
    if let (Some(instance), Some(url)) = (&instance, public_url) {
        dataset.check_public_copy(url).await.with_context(|| {
            format!(
                "the copy is made, but everyone cannot read it at {url} yet, so that was not added \
                 as a location"
            )
        })?;
        let request = LocationsRequest {
            dataset: dataset.slug().clone(),
            add: vec![Location::Https { url: url.into() }],
            remove: Vec::new(),
        };
        request.add[0].validate()?;
        instance.edit_locations(&request).await?;
    }
    if ctx.json {
        return print_json(&json!({
            "name": plain_name(&dataset),
            "pinned": dataset.pinned().to_string(),
            "to": args.to.to_string(),
            "copied": done,
            "added": instance.is_some(),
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
    } else if instance.is_some() {
        text += &format!(
            "Added {} to the locations of {name}. Run this command again after every new version.",
            public_url.unwrap_or_default()
        );
    } else {
        let url = public_url.map_or("https://<the bucket's public address>".into(), String::from);
        text += &format!(
            "To let people read from it, make {} publicly readable. Then its owner adds it as a \
             location:\n\n    igloo locations {name} --add {url}\n\n\
             Check it afterwards with `igloo verify {name} --remote`. Run this command again after \
             every new version.",
            args.to
        );
    }
    print(text)
}
