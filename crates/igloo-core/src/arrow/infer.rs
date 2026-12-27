//! The types of a CSV file's columns, measured on every row.
//!
//! Unlike the `arrow-csv` crate's own guess, numbers with leading zeros stay text, because they are
//! codes: a ZIP code, or a station's ID.

use std::{io::Read, sync::Arc};

use arrow_cast::parse::string_to_datetime;
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use chrono::Utc;

use crate::error::{Error, Result};

pub(super) fn csv_schema(reader: impl Read, delimiter: u8) -> Result<SchemaRef> {
    let mut csv = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .from_reader(reader);
    let wrong = |e: csv::Error| Error::Unsupported(format!("this is not a CSV file: {e}"));
    let names = csv.headers().map_err(wrong)?.clone();
    let mut kinds = vec![DataType::Null; names.len()];
    let mut row = csv::StringRecord::new();
    while csv.read_record(&mut row).map_err(wrong)? {
        for (kind, value) in kinds.iter_mut().zip(&row) {
            if !value.is_empty() && *kind != DataType::Utf8 {
                *kind = join(kind, measure(value));
            }
        }
    }
    let fields = names.iter().zip(kinds).map(|(name, kind)| {
        // A column without a value is text, so that every engine can read it.
        let kind = if kind == DataType::Null {
            DataType::Utf8
        } else {
            kind
        };
        Field::new(name.trim_start_matches('\u{feff}'), kind, true)
    });
    Ok(Arc::new(Schema::new(fields.collect::<Vec<_>>())))
}

const TIMESTAMP: DataType = DataType::Timestamp(TimeUnit::Microsecond, None);

fn join(a: &DataType, b: DataType) -> DataType {
    use DataType::*;
    match (a, &b) {
        (Null, _) => b,
        (a, _) if *a == b => b,
        (Int64, Float64) | (Float64, Int64) => Float64,
        (Date32, Timestamp(..)) | (Timestamp(..), Date32) => TIMESTAMP,
        _ => Utf8,
    }
}

fn measure(value: &str) -> DataType {
    let digits = value.strip_prefix('-').unwrap_or(value).as_bytes();
    match digits {
        [b'0', b'0'..=b'9', ..] => DataType::Utf8,
        [b'0'..=b'9', ..] if value.parse::<i64>().is_ok() => DataType::Int64,
        // Longer than any number: an ID.
        [b'0'..=b'9', ..] if digits.iter().all(u8::is_ascii_digit) => DataType::Utf8,
        [b'0'..=b'9' | b'.', ..] if value.parse::<f64>().is_ok() => DataType::Float64,
        [b'0'..=b'9', _, _, _, b'-', _, _, b'-', _, _, ..] if value == str_of(digits) => {
            match string_to_datetime(&Utc, value) {
                Ok(_) if value.len() == 10 => DataType::Date32,
                Ok(_) => TIMESTAMP,
                Err(_) => DataType::Utf8,
            }
        }
        _ if value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("false") => {
            DataType::Boolean
        }
        _ => DataType::Utf8,
    }
}

fn str_of(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_types() {
        let text = "\u{feff}zip,n,x,day,at,ok,id,none,mixed\n\
            01234,1,1,2026-05-01,2026-05-01T10:00:00Z,true,99999999999999999999,,1\n\
            98765,-20,2.5e3,2026-05-02,2026-05-01 10:00:00.5,FALSE,1,,x\n\
            ,,.5,,2026-05-03,,,,\n";
        let schema = csv_schema(text.as_bytes(), b',').unwrap();
        let kinds: Vec<_> = schema
            .fields()
            .iter()
            .map(|f| (f.name().as_str(), f.data_type().clone()))
            .collect();
        use DataType::*;
        assert_eq!(
            kinds,
            [
                ("zip", Utf8),
                ("n", Int64),
                ("x", Float64),
                ("day", Date32),
                ("at", TIMESTAMP),
                ("ok", Boolean),
                ("id", Utf8),
                ("none", Utf8),
                ("mixed", Utf8),
            ]
        );
        assert!(csv_schema(&b"a,b\n1\n"[..], b',').is_err());
    }
}
