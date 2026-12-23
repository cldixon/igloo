//! The tables in a dataset, and record batches as compact text.

use arrow_array::RecordBatch;
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use arrow_schema::{ArrowError, Schema};
use igloo_core::{Dataset, DatasetFile, Format};

use crate::untrusted::line;

const MAX_CELL: usize = 200;
const MAX_TEXT: usize = 40_000;

/// The files that can be read as tables.
pub fn tabular(dataset: &Dataset) -> Vec<DatasetFile> {
    dataset
        .files()
        .iter()
        .filter_map(|file| dataset.open(&file.path).ok())
        .filter(|file| {
            matches!(
                file.format(),
                Some(Format::Parquet | Format::Csv | Format::Tsv | Format::Jsonl | Format::Arrow)
            )
        })
        .collect()
}

/// A header line and one line per row, with `|` between cells. Long cells are cut, and so is the
/// table when it would flood the reader. Returns the text and how many rows it holds.
pub fn render(schema: &Schema, batches: &[RecordBatch]) -> Result<(String, usize), ArrowError> {
    let row = |cells: Vec<String>| cells.join(" | ") + "\n";
    let mut text = row(schema
        .fields()
        .iter()
        .map(|field| cell(field.name()))
        .collect());
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = 0;
    for batch in batches {
        let columns = batch
            .columns()
            .iter()
            .map(|column| ArrayFormatter::try_new(column, &options))
            .collect::<Result<Vec<_>, _>>()?;
        for index in 0..batch.num_rows() {
            let cells = columns
                .iter()
                .map(|column| Ok(cell(&column.value(index).try_to_string()?)))
                .collect::<Result<_, ArrowError>>()?;
            let next = row(cells);
            if rows > 0 && text.len() + next.len() > MAX_TEXT {
                return Ok((text, rows));
            }
            text.push_str(&next);
            rows += 1;
        }
    }
    Ok((text, rows))
}

fn cell(value: &str) -> String {
    line(value, MAX_CELL).replace('|', "\\|")
}
