//! `info`, `ls` and `log`.

use anyhow::Result;
use igloo_core::{
    Client, Dataset, Error, Name,
    record::{Location, VersionRecord},
};
use serde_json::json;

use super::{plain_name, warn_about_locations};
use crate::cli::{InstanceArgs, Log};
use crate::context::{Context, no_version};
use crate::output::{
    Align::{Left, Right},
    bytes, count, line, number, paragraph, print, print_json, shorten, table,
};

pub async fn info(ctx: &Context, name: Name) -> Result<()> {
    let client = ctx.client().await?;
    let dataset = client.resolve_name(&name).await?;
    if ctx.json {
        return print_json(&json!({
            "name": plain_name(&dataset),
            "pinned": dataset.pinned().to_string(),
            "private": dataset.is_private(),
            "dataset": dataset.record(),
            "version": dataset.version(),
            "files": dataset.files(),
        }));
    }
    print(describe(&dataset))?;
    warn_about_locations(&dataset);
    Ok(())
}

fn describe(dataset: &Dataset) -> String {
    let (record, version) = (dataset.record(), dataset.version());
    let mut out = String::new();
    let name = plain_name(dataset);
    match &record.title {
        Some(title) => out += &format!("{}\n{name}\n", line(title)),
        None => out += &format!("{name}\n"),
    }
    if let Some(description) = &record.description {
        out += &format!("\n{}\n", paragraph(description).trim());
    }
    out.push('\n');

    let latest = record.latest.as_ref().map(|latest| latest.version);
    let mut number_text = format!("{} ({})", version.version, day(version.created_at.as_str()));
    match latest {
        Some(latest) if latest != version.version => {
            number_text += &format!("; the latest is {latest}");
        }
        _ => {}
    }
    let mut size = format!("{}, {}", count(version.files, "file"), bytes(version.bytes));
    if let Some(rows) = version.rows {
        size += &format!(", {}", count(rows, "row"));
    }
    let mut facts = vec![
        ("Version", number_text),
        ("Size", size),
        (
            "Licence",
            record.license.as_deref().map_or("not stated".into(), line),
        ),
    ];
    if let Some(note) = &version.note {
        facts.insert(1, ("Note", line(note)));
    }
    if dataset.is_private() {
        facts.push(("Access", "private: shared with you, or yours".into()));
    }
    if !record.tags.is_empty() {
        facts.push(("Tags", line(&record.tags.join(", "))));
    }
    facts.push(("Pinned", dataset.pinned().to_string()));
    for (at, location) in record.locations.iter().enumerate() {
        let title = if at == 0 { "Locations" } else { "" };
        facts.push((title, show_location(location)));
    }
    let rows: Vec<_> = facts
        .into_iter()
        .map(|(title, value)| vec![title.to_string(), value])
        .collect();
    out += &table(&[Left, Left], &rows);

    const MOST: usize = 15;
    out += &format!("\nFiles\n{}", indent(&file_table(dataset, MOST)));
    let more = dataset.files().len().saturating_sub(MOST);
    if more > 0 {
        out += &format!(
            "  … and {}; see `igloo ls {name}`\n",
            count(more as u64, "more file")
        );
    }
    if !version.columns.is_empty() {
        let rows: Vec<_> = version
            .columns
            .iter()
            .map(|column| vec![line(&column.name), line(&column.column_type)])
            .collect();
        out += &format!("\nColumns\n{}", indent(&table(&[Left, Left], &rows)));
    }
    out
}

pub fn show_location(location: &Location) -> String {
    match location {
        Location::Https { url } => line(url),
        Location::Gate { url } => format!("{} (gives out links)", line(url)),
    }
}

fn indent(text: &str) -> String {
    text.lines().map(|line| format!("  {line}\n")).collect()
}

/// `2026-12-23` of a time.
pub fn day(time: &str) -> &str {
    time.get(..10).unwrap_or(time)
}

fn file_table(dataset: &Dataset, most: usize) -> String {
    let files = dataset.files().iter().take(most);
    let rows: Vec<_> = files
        .map(|file| {
            vec![
                bytes(file.size),
                file.rows.map_or(String::new(), number),
                file.format
                    .map_or(String::new(), |format| format.to_string()),
                line(&file.path),
            ]
        })
        .collect();
    table(&[Right, Right, Left, Left], &rows)
}

pub async fn ls(ctx: &Context, name: Name) -> Result<()> {
    let client = ctx.client().await?;
    let dataset = client.resolve_name(&name).await?;
    if ctx.json {
        return print_json(&dataset.files());
    }
    print(file_table(&dataset, usize::MAX))?;
    warn_about_locations(&dataset);
    Ok(())
}

pub async fn log(ctx: &Context, args: Log) -> Result<()> {
    no_version(&args.name)?;
    let client = ctx.client().await?;
    let (versions, newest) = match client.resolve_name(&args.name).await {
        Ok(dataset) => {
            let versions = client.versions(&dataset, args.limit).await?;
            (versions, dataset.version().version)
        }
        // The owner's token is enough to see the history of their private datasets.
        Err(error @ Error::NotFound(_)) => {
            let Some(mut versions) = own_versions(ctx, &client, &args.name).await else {
                return Err(error.into());
            };
            let newest = versions.first().map_or(0, |newest| newest.version);
            versions.truncate(args.limit);
            (versions, newest)
        }
        Err(error) => return Err(error.into()),
    };
    if ctx.json {
        return print_json(&versions);
    }
    let rows: Vec<_> = versions
        .iter()
        .map(|version| {
            vec![
                version.version.to_string(),
                day(version.created_at.as_str()).into(),
                count(version.files, "file"),
                bytes(version.bytes),
                version.manifest.sha256.to_string()[..12].into(),
                shorten(&line(version.note.as_deref().unwrap_or_default()), 100),
            ]
        })
        .collect();
    print(table(&[Right, Left, Right, Right, Left, Left], &rows))?;
    let hidden = newest.saturating_sub(versions.len() as u64);
    if hidden > 0 && versions.len() == args.limit {
        crate::output::note(format!(
            "{} not shown; use -n",
            count(hidden, "older version")
        ));
    }
    Ok(())
}

/// Ask the user's own instance, if the name is theirs.
async fn own_versions(ctx: &Context, client: &Client, name: &Name) -> Option<Vec<VersionRecord>> {
    let (instance, _) = ctx
        .instance_of(client, name, &InstanceArgs::from_env())
        .await
        .ok()?;
    let found = instance.versions(&name.dataset).await.ok()??;
    Some(found.versions)
}
