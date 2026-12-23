//! `edit` and `locations`: change a dataset's record without a new version.

use anyhow::{Result, bail};
use igloo_core::{Name, publish::LocationsRequest, record::Location};
use serde_json::json;

use super::{info::show_location, publish::meta};
use crate::cli::{Edit, LocationType, Locations};
use crate::context::Context;
use crate::output::{print, print_json};

pub async fn edit(ctx: &Context, args: Edit) -> Result<()> {
    let meta = meta(&args.meta)?;
    meta.validate()?;
    let client = ctx.client().await?;
    let (instance, _) = ctx.instance_of(&client, &args.name, &args.instance).await?;
    instance.edit_metadata(&args.name.dataset, meta).await?;
    if ctx.json {
        return print_json(&json!({ "name": args.name.to_string(), "edited": true }));
    }
    print(format!(
        "Changed {}. Its files and versions are as they were.",
        args.name
    ))
}

pub async fn locations(ctx: &Context, args: Locations) -> Result<()> {
    let client = ctx.client().await?;
    if args.add.is_empty() && args.remove.is_empty() {
        let dataset = client.resolve_name(&args.name).await?;
        return show(ctx, &args.name, &dataset.record().locations);
    }
    let add = args.add.iter().map(|url| {
        let url = url.trim_end_matches('/').to_owned();
        match args.location_type {
            LocationType::Https => Location::Https { url },
            LocationType::Gate => Location::Gate { url },
        }
    });
    let request = LocationsRequest {
        dataset: args.name.dataset.clone(),
        add: add.collect(),
        remove: args.remove.clone(),
    };
    for location in &request.add {
        location.validate()?;
    }
    let (instance, _) = ctx.instance_of(&client, &args.name, &args.instance).await?;
    let own = instance.origin().origin().ascii_serialization();
    if request
        .remove
        .iter()
        .any(|u| u.trim_end_matches('/') == own)
    {
        bail!("{own} is the instance itself, which always stays a location of its datasets");
    }
    if let Ok(dataset) = client.resolve_name(&args.name).await {
        let known = &dataset.record().locations;
        // The instance looks for exactly this text, and would not say that it found nothing.
        let unknown = |url: &&String| known.iter().all(|location| location.url() != *url);
        if let Some(url) = request.remove.iter().find(unknown) {
            bail!(
                "{0} has no location {url}; see `igloo locations {0}`",
                args.name
            );
        }
    }
    instance.edit_locations(&request).await?;
    match client.resolve_name(&args.name).await {
        Ok(dataset) => show(ctx, &args.name, &dataset.record().locations),
        // A private dataset that this computer is not signed in to read.
        Err(_) if ctx.json => print_json(&json!({ "name": args.name.to_string() })),
        Err(_) => print(format!("Changed the locations of {}.", args.name)),
    }
}

fn show(ctx: &Context, name: &Name, locations: &[Location]) -> Result<()> {
    if ctx.json {
        return print_json(&json!({ "name": name.to_string(), "locations": locations }));
    }
    let lines = locations
        .iter()
        .map(|location| show_location(location) + "\n");
    print(lines.collect::<String>())
}
