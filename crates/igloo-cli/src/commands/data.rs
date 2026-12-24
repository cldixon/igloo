//! Reading: `ls`, `info`, `head`, `query`, `get` and `open`.

use std::{io::IsTerminal, path::PathBuf};

use anyhow::{Result, bail};
use arrow_array::RecordBatch;
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::Schema;
use igloo_core::{
    Address, Kind, Outcome, Place, RemoteFile,
    api::{FileEntry, Preview},
    sql,
};
use serde_json::{Value, json};

use super::{day, size};
use crate::{
    AnswerIsNo, Context,
    cli::{Get, Head, Ls, Query},
    output::{
        Align::{Left, Right},
        bytes, count, grid, grid_within, line, note, number, paragraph, print, print_json,
        terminal_width, write,
    },
    progress::Bar,
};

/// Rows of a query that are printed as a table, unless told otherwise.
const ROWS: usize = 100;
/// Files that `info` lists.
const FILES: usize = 20;

pub async fn ls(ctx: &Context, args: Ls) -> Result<()> {
    let address = match &args.name {
        None => None,
        // `data.example.com` alone.
        Some(name) if name.trim_end_matches('/').parse::<Place>().is_err() => {
            match name.parse::<Address>() {
                Ok(address) if name.contains(['.', ':']) || name == "localhost" => Some(address),
                _ => {
                    name.parse::<Place>()?;
                    None
                }
            }
        }
        Some(name) => {
            let mut place: Place = name.parse()?;
            if let Some(folder) = args.folder {
                if !place.path.is_empty() {
                    bail!("give the folder once: {name}/{folder}");
                }
                place.path = folder;
            }
            return files(ctx, place, args.recursive).await;
        }
    };
    if args.folder.is_some() {
        bail!("give a dataset before the folder");
    }
    let instance = ctx.client.instance(address.as_ref()).await?;
    let datasets = instance.datasets(None).await?;
    if ctx.json {
        return print_json(&json!({ "datasets": datasets }));
    }
    if datasets.is_empty() {
        note(if instance.has_token() {
            "There are no datasets yet. Make one with `igloo add`, or connect a bucket with `igloo \
             bucket add`."
        } else {
            "There are no public datasets here."
        });
        return Ok(());
    }
    let start = address.map(|a| format!("{a}/")).unwrap_or_default();
    let rows = datasets.iter().map(|dataset| {
        let about = match &dataset.problem {
            Some(problem) => format!("Problem: {}", problem.message),
            None => dataset.title.clone().unwrap_or_default(),
        };
        vec![
            line(&format!("{start}{}", dataset.slug)),
            if dataset.public { "public" } else { "private" }.into(),
            size(dataset.stats.as_ref()),
            line(&about),
        ]
    });
    let headings = [("NAME", Left), ("", Left), ("SIZE", Left), ("TITLE", Left)];
    print(grid(&headings, rows.collect()))
}

async fn files(ctx: &Context, place: Place, recursive: bool) -> Result<()> {
    let handle = ctx.client.handle(&place).await?;
    let folder = match place.path.trim_end_matches('/') {
        "" => String::new(),
        folder => format!("{folder}/"),
    };
    let list = if recursive {
        let mut all = handle.all_files(None).await?;
        all.files.retain(|file| file.path.starts_with(&folder));
        all
    } else {
        handle.all_files(Some(&folder)).await?
    };
    if list.files.is_empty() && list.folders.as_ref().is_none_or(Vec::is_empty) {
        if !folder.is_empty() {
            bail!("there is nothing in {folder}");
        }
        note("There are no files in it.");
    }
    if ctx.json {
        return print_json(&list);
    }
    let folders = list.folders.iter().flatten();
    let folders = folders.map(|folder| vec![line(folder), String::new(), String::new()]);
    let rows: Vec<_> = folders.chain(list.files.iter().map(file_row)).collect();
    if rows.is_empty() {
        return Ok(());
    }
    print(grid(&FILE_HEADINGS, rows))
}

const FILE_HEADINGS: [(&str, crate::output::Align); 3] =
    [("PATH", Left), ("SIZE", Right), ("CHANGED", Left)];

fn file_row(file: &FileEntry) -> Vec<String> {
    let changed = file.last_modified.as_deref().map_or(String::new(), day);
    vec![line(&file.path), bytes(file.size), changed]
}

pub async fn info(ctx: &Context, place: Place) -> Result<()> {
    let handle = ctx.client.handle(&place.without_path()?).await?;
    let dataset = handle.open().await?;
    let detail = dataset.detail();
    // The instance measures the columns, so nothing is downloaded for this.
    let first = dataset.files().iter().find(|file| file.is_table());
    let preview = match first {
        Some(file) => handle.preview(file.path(), 1).await.ok(),
        None => None,
    };
    if ctx.json {
        let mut value = serde_json::to_value(detail)?;
        let files: Vec<_> = dataset.files().iter().map(RemoteFile::entry).collect();
        value["files"] = json!(files);
        if let Some(preview) = preview {
            value["columns"] = json!({ "path": preview.path, "columns": preview.columns });
        }
        return print_json(&value);
    }

    let about = &detail.dataset;
    let mut text = String::new();
    if let Some(title) = &about.title {
        text += &format!("{}\n", line(title));
    }
    let address = handle.instance().address();
    text += &match &handle_kind(&dataset) {
        Kind::Dataset(slug) => format!("{address}/{slug}\n"),
        Kind::Share(_) => format!("shared from {address}\n"),
    };
    if let Some(description) = &about.description {
        text += &format!("\n{}\n", paragraph(description).trim_end());
    }
    text.push('\n');
    let mut fact = |name: &str, value: String| text += &format!("{name:9} {value}\n");
    let access = if about.public { "public" } else { "private" };
    fact("Access", access.into());
    let total = dataset.files().iter().map(RemoteFile::size).sum();
    let files = dataset.files().len() as u64;
    fact(
        "Size",
        format!("{}, {}", count(files, "file"), bytes(total)),
    );
    if let Some(license) = &about.license {
        fact("License", line(license));
    }
    if !about.tags.is_empty() {
        fact("Tags", line(&about.tags.join(", ")));
    }
    if let Some(source) = &about.source {
        let folder = match &*source.prefix {
            "" => "all of it".into(),
            prefix => line(prefix),
        };
        fact("Bucket", format!("{}: {folder}", line(&source.bucket)));
    }
    if let Some(problem) = &about.problem {
        fact("Problem", line(&problem.message));
    }
    print(&text)?;

    if files > 0 {
        let rows = dataset.files().iter().take(FILES);
        let rows = rows.map(|file| file_row(file.entry())).collect();
        print(format!("\n{}", grid(&FILE_HEADINGS, rows)))?;
        if files > FILES as u64 {
            note(format!(
                "and {} more; `igloo ls -r` lists all",
                number(files - FILES as u64)
            ));
        }
    }
    if let Some(preview) = preview {
        let rows = preview.columns.iter();
        let rows = rows.map(|c| vec![line(&c.name), line(&c.kind)]).collect();
        let title = line(&preview.path);
        print(format!(
            "\nColumns of {title}\n{}",
            grid(&[("NAME", Left), ("TYPE", Left)], rows)
        ))?;
    }
    if let Some(readme) = &detail.readme {
        print(format!("\nREADME\n\n{}", paragraph(readme).trim()))?;
    }
    Ok(())
}

fn handle_kind(dataset: &igloo_core::Dataset) -> Kind {
    dataset.handle().kind().clone()
}

pub async fn head(ctx: &Context, args: Head) -> Result<()> {
    let place = args.file;
    if place.path.is_empty() {
        bail!("name a file of it too; `igloo ls` lists them");
    }
    let handle = ctx.client.handle(&place).await?;
    let preview = handle.preview(&place.path, args.rows.into()).await?;
    if ctx.json {
        return print_json(&preview);
    }
    print(render_preview(&preview, terminal_width()))?;
    if let Some(all) = preview.row_count.filter(|n| *n > preview.rows.len() as u64) {
        note(format!("{} of {} rows", preview.rows.len(), number(all)));
    }
    Ok(())
}

/// Rows from the instance as text.
pub fn render_preview(preview: &Preview, width: Option<usize>) -> String {
    let names: Vec<_> = preview.columns.iter().map(|c| line(&c.name)).collect();
    let numeric = ["INT", "DOUBLE", "FLOAT", "DECIMAL"];
    let headings = names.iter().zip(&preview.columns).map(|(name, column)| {
        let right = numeric.iter().any(|kind| column.kind.contains(kind));
        (&**name, if right { Right } else { Left })
    });
    let cell = |value: &Value| match value {
        Value::Null => String::new(),
        Value::String(text) => line(text),
        value => line(&value.to_string()),
    };
    let rows = preview
        .rows
        .iter()
        .map(|row| row.iter().map(cell).collect());
    grid_within(width, &headings.collect::<Vec<_>>(), rows.collect())
}

pub async fn query(ctx: &Context, args: Query) -> Result<()> {
    let sql = if args.sql == "-" {
        std::io::read_to_string(std::io::stdin())?
    } else {
        args.sql
    };
    let as_table = !ctx.json && !args.csv;
    let limit = args.rows.or(as_table.then_some(ROWS));
    let answer = sql::query(&ctx.client, &sql, limit, None).await?;
    if args.csv {
        let mut out = Vec::new();
        let mut writer = arrow_csv::Writer::new(&mut out);
        if answer.batches.is_empty() {
            writer.write(&RecordBatch::new_empty(answer.schema.clone()))?;
        }
        for batch in &answer.batches {
            writer.write(batch)?;
        }
        drop(writer);
        write(&out)?;
    } else if ctx.json {
        let mut out = Vec::new();
        let mut writer = arrow_json::ArrayWriter::new(&mut out);
        writer.write_batches(&answer.batches.iter().collect::<Vec<_>>())?;
        writer.finish()?;
        if out.is_empty() {
            out.extend(b"[]");
        }
        out.push(b'\n');
        write(&out)?;
    } else {
        print(render_rows(&answer.schema, &answer.batches)?)?;
    }
    if answer.more {
        note(format!(
            "There are more rows. These are the first {}; use -n for more, or --csv or --json for all.",
            number(answer.rows() as u64)
        ));
    }
    Ok(())
}

/// Record batches as text.
fn render_rows(schema: &Schema, batches: &[RecordBatch]) -> Result<String> {
    let names: Vec<_> = schema.fields().iter().map(|f| line(f.name())).collect();
    let headings = names.iter().zip(schema.fields()).map(|(name, field)| {
        let right = field.data_type().is_numeric();
        (&**name, if right { Right } else { Left })
    });
    let options = FormatOptions::new().with_display_error(true);
    let mut rows = Vec::new();
    for batch in batches {
        let columns = batch.columns().iter();
        let columns = columns.map(|column| ArrayFormatter::try_new(column, &options));
        let columns = columns.collect::<Result<Vec<_>, _>>()?;
        for row in 0..batch.num_rows() {
            let cell = |column: &ArrayFormatter<'_>| line(&column.value(row).to_string());
            rows.push(columns.iter().map(cell).collect());
        }
    }
    Ok(grid(&headings.collect::<Vec<_>>(), rows))
}

pub async fn get(ctx: &Context, args: Get) -> Result<()> {
    let handle = ctx.client.handle(&args.name).await?;
    let dataset = handle.open().await?;
    let mut chosen = args.files;
    if !args.name.path.is_empty() {
        chosen.push(args.name.path.clone());
    }
    // `flows/2026` can be a folder too.
    for path in &mut chosen {
        let folder = format!("{path}/");
        let is_file = dataset.file(path).is_ok();
        if !is_file
            && dataset
                .files()
                .iter()
                .any(|f| f.path().starts_with(&folder))
        {
            *path = folder;
        }
    }
    let files = if chosen.is_empty() {
        dataset.files().to_vec()
    } else {
        dataset.select(&chosen)?
    };
    let dir = args
        .output
        .unwrap_or_else(|| PathBuf::from(&dataset.detail().dataset.slug));
    let done = RemoteFile::download(&files, &dir, &Bar::new("Downloading")).await?;

    let (mut saved, mut unchanged, mut failed) = (0, 0, Vec::new());
    for file in &done {
        match &file.outcome {
            Ok(Outcome::Saved(_)) => saved += 1,
            Ok(Outcome::Unchanged(_)) => unchanged += 1,
            Err(error) => failed.push((&file.path, error)),
        }
    }
    if ctx.json {
        let files = done.iter().map(|file| match &file.outcome {
            Ok(outcome) => {
                let new = matches!(outcome, Outcome::Saved(_));
                let outcome_text = if new { "saved" } else { "unchanged" };
                json!({ "path": file.path, "size": file.size, "outcome": outcome_text,
                        "file": outcome.path() })
            }
            Err(error) => {
                json!({ "path": file.path, "size": file.size, "outcome": "failed",
                        "message": error.to_string() })
            }
        });
        print_json(&json!({ "dir": dir, "files": files.collect::<Vec<_>>() }))?;
    } else {
        let total = files.iter().map(RemoteFile::size).sum();
        let mut text = format!("{} saved to {}", count(saved, "file"), dir.display());
        if unchanged > 0 {
            text += &format!(", {} there already", number(unchanged));
        }
        print(format!("{text} ({} in all)", bytes(total)))?;
        const MOST: usize = 10;
        for (path, error) in failed.iter().take(MOST) {
            note(line(&format!("igloo: {path}: {error}")));
        }
        if failed.len() > MOST {
            note(format!("igloo: and {} more like that", failed.len() - MOST));
        }
    }
    if failed.is_empty() {
        return Ok(());
    }
    if !ctx.json {
        note(format!(
            "{} could not be saved. Run the command again to go on.",
            count(failed.len() as u64, "file")
        ));
    }
    Err(AnswerIsNo.into())
}

pub async fn open(ctx: &Context, place: Place) -> Result<()> {
    let handle = ctx.client.handle(&place).await?;
    let url = handle.file_url(&place.path);
    if ctx.json {
        return print_json(&json!({ "url": url.as_str() }));
    }
    print(url.as_str())?;
    if std::io::stdout().is_terminal() {
        open::that_detached(url.as_str())?;
    }
    Ok(())
}
