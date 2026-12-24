//! Rows as compact text: a heading and one line per row, with `|` between cells.

use anyhow::Result;
use arrow_cast::display::{ArrayFormatter, FormatOptions};
use igloo_core::{api::Preview, sql::Answer};
use serde_json::Value;

use super::untrusted::line;

const MAX_CELL: usize = 500;
/// An answer is cut here, so that it does not flood whoever reads it.
const MAX_TEXT: usize = 40_000;

/// The text, and how many rows are in it.
pub fn answer(answer: &Answer) -> Result<(String, usize)> {
    let names = answer
        .schema
        .fields()
        .iter()
        .map(|field| cell(field.name()));
    let mut table = Table::new(names);
    let options = FormatOptions::default().with_null("NULL");
    for batch in &answer.batches {
        let columns = batch.columns().iter();
        let columns = columns.map(|column| ArrayFormatter::try_new(column, &options));
        let columns = columns.collect::<Result<Vec<_>, _>>()?;
        for row in 0..batch.num_rows() {
            let cells = columns.iter().map(|c| c.value(row).try_to_string());
            let cells = cells.collect::<Result<Vec<_>, _>>()?;
            if !table.push(cells.iter().map(|text| cell(text))) {
                return Ok((table.text, table.rows));
            }
        }
    }
    Ok((table.text, table.rows))
}

/// The same for rows from the instance.
pub fn preview(preview: &Preview) -> (String, usize) {
    let names = preview.columns.iter();
    let mut table = Table::new(names.map(|c| cell(&format!("{} {}", c.name, c.kind))));
    for row in &preview.rows {
        let cells = row.iter().map(|value| match value {
            Value::Null => "NULL".into(),
            Value::String(text) => cell(text),
            value => cell(&value.to_string()),
        });
        if !table.push(cells) {
            break;
        }
    }
    (table.text, table.rows)
}

struct Table {
    text: String,
    rows: usize,
}

impl Table {
    fn new(names: impl Iterator<Item = String>) -> Self {
        let mut text = join(names);
        text.truncate(text.floor_char_boundary(MAX_TEXT));
        Self { text, rows: 0 }
    }

    /// Whether there was room for it.
    fn push(&mut self, cells: impl Iterator<Item = String>) -> bool {
        let row = join(cells);
        if self.text.len() + row.len() > MAX_TEXT {
            return false;
        }
        self.text += &row;
        self.rows += 1;
        true
    }
}

fn join(cells: impl Iterator<Item = String>) -> String {
    cells.collect::<Vec<_>>().join(" | ") + "\n"
}

fn cell(value: &str) -> String {
    line(value, MAX_CELL).replace('|', "\\|")
}
