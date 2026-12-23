//! `cat`: rows of a table, or a file as it is.

use std::io::IsTerminal;

use anyhow::{Result, bail};
use arrow_array::RecordBatch;
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::{DataType, Schema};
use futures::StreamExt;
use igloo_core::{Format, arrow::ScanOptions};

use super::warn_about_locations;
use crate::cli::Cat;
use crate::context::Context;
use crate::output::{Align, line, note, paragraph, print, shorten, table, terminal_width, write};

/// The widest a cell gets on a terminal.
const CELL: usize = 40;

pub fn is_table(format: Option<Format>) -> bool {
    use Format::*;
    matches!(format, Some(Parquet | Csv | Tsv | Jsonl | Arrow))
}

pub async fn run(ctx: &Context, args: Cat) -> Result<()> {
    let client = ctx.client().await?;
    let dataset = client.resolve_name(&args.name).await?;
    let file = dataset.open(&args.path)?;
    if args.raw || !is_table(file.format()) {
        if !args.columns.is_empty() {
            bail!("{} is not a table, so it has no columns", args.path);
        }
        let bytes = file.read().await?;
        warn_about_locations(&dataset);
        if !std::io::stdout().is_terminal() {
            return write(&bytes);
        }
        return match std::str::from_utf8(&bytes) {
            Ok(text) => print(paragraph(text)),
            Err(_) => bail!(
                "{} is not text; send it to a file, or use `igloo get`",
                args.path
            ),
        };
    }

    let options = ScanOptions {
        columns: (!args.columns.is_empty()).then_some(args.columns),
        limit: (!args.all).then_some(args.head),
        ..Default::default()
    };
    let mut scan = file.scan(options).await?;
    let schema = scan.schema();
    if ctx.json {
        while let Some(batch) = scan.next().await {
            write(&to_json_lines(&batch?)?)?;
        }
    } else {
        let mut printed = 0;
        let width = terminal_width();
        if args.all {
            // Laid out piece by piece, so that a long table does not have to fit in memory.
            while let Some(batch) = scan.next().await {
                let batch = batch?;
                let text = render(&schema, std::slice::from_ref(&batch), width)?;
                let heading = text.split_inclusive('\n').skip(usize::from(printed > 0));
                print(heading.collect::<String>())?;
                printed += batch.num_rows();
            }
        } else {
            let batches = scan.collect().await?;
            printed = batches.iter().map(RecordBatch::num_rows).sum();
            print(render(&schema, &batches, width)?)?;
        }
        let rows = file.entry().rows.unwrap_or(0);
        if rows > printed as u64 {
            note(format!(
                "{printed} of {} rows; use -n or --all",
                crate::output::number(rows)
            ));
        }
    }
    warn_about_locations(&dataset);
    Ok(())
}

fn to_json_lines(batch: &RecordBatch) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut writer = arrow_json::LineDelimitedWriter::new(&mut out);
    writer.write(batch)?;
    writer.finish()?;
    Ok(out)
}

/// Rows as text, header first.
pub fn cells(schema: &Schema, batches: &[RecordBatch]) -> Result<(Vec<Align>, Vec<Vec<String>>)> {
    let aligns = schema.fields().iter().map(|field| match field.data_type() {
        kind if kind.is_numeric() => Align::Right,
        DataType::Decimal128(..) | DataType::Decimal256(..) => Align::Right,
        _ => Align::Left,
    });
    let options = FormatOptions::new().with_display_error(true);
    let mut rows = vec![
        schema
            .fields()
            .iter()
            .map(|field| line(field.name()))
            .collect(),
    ];
    for batch in batches {
        let columns = batch.columns().iter();
        let columns = columns.map(|column| ArrayFormatter::try_new(column, &options));
        let columns = columns.collect::<Result<Vec<_>, _>>()?;
        for row in 0..batch.num_rows() {
            let cell = |column: &ArrayFormatter<'_>| line(&column.value(row).to_string());
            rows.push(columns.iter().map(cell).collect());
        }
    }
    Ok((aligns.collect(), rows))
}

fn render(schema: &Schema, batches: &[RecordBatch], width: Option<usize>) -> Result<String> {
    let (aligns, mut rows) = cells(schema, batches)?;
    if let Some(width) = width {
        for cell in rows.iter_mut().flatten() {
            *cell = shorten(cell, CELL.min(width));
        }
        let text = table(&aligns, &rows);
        return Ok(text
            .lines()
            .map(|line| shorten(line, width) + "\n")
            .collect());
    }
    Ok(table(&aligns, &rows))
}

/// The first rows of a file, for a preview.
#[cfg(feature = "tui")]
pub async fn preview(dataset: &igloo_core::Dataset, path: &str, rows: usize) -> Result<String> {
    let options = ScanOptions {
        limit: Some(rows),
        ..Default::default()
    };
    let scan = dataset.open(path)?.scan(options).await?;
    let schema = scan.schema();
    render(&schema, &scan.collect().await?, Some(400))
}
