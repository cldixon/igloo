//! `search`: the main site, and what only this computer knows.

use std::io::IsTerminal;

use anyhow::Result;
use futures::future::join_all;
use igloo_core::{
    Error,
    auth::FindInstance,
    index::{PrivateIndex, matches},
    site::{DatasetSummary, SearchQuery, SiteClient},
};
use serde_json::{Value, json};

use crate::cli::Search;
use crate::context::Context;
use crate::output::{
    bytes, count, line, note, paragraph, print, print_json, shorten, terminal_width,
};

pub async fn run(ctx: &Context, args: Search) -> Result<()> {
    let words = args.query.join(" ");
    let query = SearchQuery {
        q: (!words.trim().is_empty()).then_some(words),
        column: args.column,
        column_type: args.column_type,
        format: args.format,
        tag: args.tag,
        owner: args.owner,
        limit: Some(args.limit),
        cursor: args.cursor,
    };
    // Further pages are of published datasets; the private ones came with the first.
    let private = if args.public || query.cursor.is_some() {
        Vec::new()
    } else {
        find_private(ctx, &query).await?
    };
    let public = if args.private {
        Ok(None)
    } else {
        find_public(&query).await.map(Some)
    };

    let (found, cursor, failure) = match public {
        Ok(Some(results)) => (results.datasets, results.cursor, None),
        Ok(None) => (Vec::new(), None, None),
        Err(error) => (Vec::new(), None, Some(error)),
    };
    if ctx.json {
        let label = |datasets: &[DatasetSummary], private: bool| {
            let label = move |dataset: &DatasetSummary| {
                let mut value = json!(dataset);
                value["private"] = private.into();
                value
            };
            datasets.iter().map(label).collect::<Vec<Value>>()
        };
        let mut datasets = label(&private, true);
        datasets.extend(label(&found, false));
        if failure.is_none() || !datasets.is_empty() {
            let mut value = json!({ "datasets": datasets });
            if let Some(cursor) = &cursor {
                value["cursor"] = cursor.as_str().into();
            }
            print_json(&value)?;
        }
    } else {
        let mut text = String::new();
        for dataset in &private {
            text += &describe(dataset, true);
        }
        for dataset in &found {
            text += &describe(dataset, false);
        }
        if text.is_empty() && failure.is_none() {
            text = "Nothing found.".into();
        }
        print(text)?;
        if let Some(cursor) = cursor
            && std::io::stdout().is_terminal()
        {
            note(format!(
                "There is more: repeat with --cursor {}",
                line(&cursor)
            ));
        }
    }
    match failure {
        None => Ok(()),
        Some(error) => {
            Err(anyhow::Error::from(error).context("the main site could not be searched"))
        }
    }
}

async fn find_public(query: &SearchQuery) -> igloo_core::Result<igloo_core::site::SearchResults> {
    SiteClient::from_env()?.search(query).await
}

/// Private datasets this computer has opened, and those of the user's own instances. The query
/// itself stays here.
pub async fn find_private(ctx: &Context, query: &SearchQuery) -> Result<Vec<DatasetSummary>> {
    let index = PrivateIndex::of(&igloo_core::Cache::new(igloo_core::Cache::default_dir()));
    let instances = ctx.auth.store().instances().await?;
    let asks = instances.iter().map(|saved| async move {
        let instance = ctx
            .auth
            .instance(&FindInstance::Url(saved.url.clone()))
            .await?;
        let owned = match instance {
            Some(instance) => instance.datasets().await?,
            None => Vec::new(),
        };
        let private = owned.into_iter().filter(|owned| owned.private);
        let summaries = private.map(|owned| {
            DatasetSummary::new(&saved.owner, saved.handle.clone(), &owned.dataset, None)
        });
        Ok::<_, Error>(summaries.collect::<Vec<_>>())
    });
    for (saved, result) in instances.iter().zip(join_all(asks).await) {
        match result {
            Ok(datasets) if datasets.is_empty() => {}
            Ok(datasets) => index.remember(datasets)?,
            // The token is for other things than reading, which is fine.
            Err(Error::Forbidden { .. }) => {}
            Err(error) => note(format!(
                "Skipping {}: {}",
                saved.url,
                line(&error.to_string())
            )),
        }
    }
    let mut found = index.list();
    found.retain(|dataset| matches(dataset, query));
    Ok(found)
}

fn describe(dataset: &DatasetSummary, private: bool) -> String {
    let width = terminal_width().unwrap_or(120).max(40);
    let mut text = line(&dataset.name);
    if private {
        text += "  [private]";
    }
    if let Some(latest) = &dataset.latest {
        text += &format!(
            "  version {}, {}, {}",
            latest.version,
            count(latest.files, "file"),
            bytes(latest.bytes)
        );
    }
    text.push('\n');
    let about = [&dataset.title, &dataset.description].into_iter().flatten();
    for about in about {
        let first = paragraph(about)
            .trim()
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned();
        text += &format!("    {}\n", shorten(&first, width - 4));
    }
    if let Some(latest) = &dataset.latest
        && !latest.columns.is_empty()
    {
        let names: Vec<_> = latest
            .columns
            .iter()
            .map(|column| line(&column.name))
            .collect();
        text += &format!("    {}\n", shorten(&names.join(", "), width - 4));
    }
    text + "\n"
}
