//! What a file is, measured from its bytes: its format, its number of rows and its columns.
//!
//! Text files are read to the end, so a type holds for every row. Nothing is guessed from a name
//! alone: a `.csv` whose rows have different lengths is published as just a file.
//!
//! Types are DuckDB type names. In CSV and TSV, whose first line must be a header:
//!
//! - `BIGINT`: every value is a whole number that fits 64 bits. A leading zero (`02134`) or plus
//!   sign makes a column `VARCHAR`, because it is probably a code.
//! - `DOUBLE`: every value is a number; `BOOLEAN`: `true` or `false`; `DATE`: `2026-12-23`;
//!   `TIMESTAMP`: a date and time, or `TIMESTAMP WITH TIME ZONE` when every value has an offset.
//! - `VARCHAR`: anything else, and columns without any value. An empty value is missing.
//!
//! In JSON, strings stay `VARCHAR`, and values that disagree make a column `JSON`.

use std::{
    collections::HashMap,
    fmt,
    io::{self, BufRead, BufReader, Read},
};

use arrow_schema::{DataType, IntervalUnit, TimeUnit};
use parquet::file::metadata::ParquetMetaData;
use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::hash::{FileHashes, hash_reader, tee};
use crate::manifest::{Column, Format};

/// The most columns a manifest may list for a file.
const MAX_COLUMNS: usize = 2000;
/// Objects with more keys than this below the top level are maps, not structs.
const MAX_KEYS: usize = 200;

/// What measuring found out. All empty for a file of an unknown kind.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Measured {
    pub format: Option<Format>,
    pub rows: Option<u64>,
    pub schema: Option<Vec<Column>>,
    /// Why a file that looked like a table is published as just a file.
    pub problem: Option<String>,
}

impl Measured {
    fn table(format: Format, rows: u64, columns: Vec<Column>) -> Self {
        let too_many = columns.len() > MAX_COLUMNS;
        Self {
            format: Some(format),
            rows: Some(rows),
            problem: too_many.then(|| {
                format!(
                    "it has {} columns; only up to {MAX_COLUMNS} are listed, so none are",
                    columns.len()
                )
            }),
            schema: (!too_many && !columns.is_empty()).then_some(columns),
        }
    }

    pub(crate) fn just_a_file(expected: Format, reason: impl fmt::Display) -> Self {
        Self {
            problem: Some(format!("it is not a readable {expected} file: {reason}")),
            ..Self::default()
        }
    }
}

/// How to measure a file, from its first bytes. Formats without a signature also need the right
/// extension; [`measure`] then checks that the contents agree.
pub(crate) fn detect(path: &str, head: &[u8]) -> Option<Format> {
    if head.starts_with(b"PAR1") {
        return Some(Format::Parquet);
    }
    if head.starts_with(b"ARROW1") {
        return Some(Format::Arrow);
    }
    Format::from_path(path).filter(|f| !matches!(f, Format::Parquet | Format::Arrow))
}

/// Hash and measure in one pass. Parquet is only hashed: its footer is read separately.
pub(crate) fn hash_and_measure(
    reader: impl Read,
    size: u64,
    format: Option<Format>,
) -> io::Result<(FileHashes, Measured)> {
    let Some(format) = format.filter(|format| *format != Format::Parquet) else {
        return Ok((hash_reader(reader, size)?, Measured::default()));
    };
    tee(
        reader,
        |reader| hash_reader(reader, size),
        move |reader| measure(format, reader),
    )
    .map(|(hashes, measured)| (hashes, measured.unwrap_or_default()))
}

/// Measure a stream. Never fails: contents that do not fit the format make it just a file.
pub(crate) fn measure(format: Format, reader: impl Read) -> Measured {
    let result = match format {
        Format::Csv => delimited(format, b',', reader),
        Format::Tsv => delimited(format, b'\t', reader),
        Format::Jsonl => json_lines(reader),
        Format::Json => json(reader),
        Format::Arrow => arrow(reader),
        _ => return Measured::default(),
    };
    result.unwrap_or_else(|reason| Measured::just_a_file(format, reason))
}

/// Measure Parquet from its footer.
pub(crate) fn parquet(metadata: &ParquetMetaData) -> Measured {
    let file = metadata.file_metadata();
    let schema =
        parquet::arrow::parquet_to_arrow_schema(file.schema_descr(), file.key_value_metadata());
    match (schema, u64::try_from(file.num_rows())) {
        (Ok(schema), Ok(rows)) => {
            Measured::table(Format::Parquet, rows, columns(schema.fields().iter()))
        }
        (Err(error), _) => Measured::just_a_file(Format::Parquet, error),
        (_, Err(_)) => Measured::just_a_file(Format::Parquet, "its footer has a negative count"),
    }
}

fn columns<'a>(fields: impl Iterator<Item = &'a arrow_schema::FieldRef>) -> Vec<Column> {
    fields
        .map(|field| Column {
            name: field.name().clone(),
            column_type: duckdb_type(field.data_type()),
        })
        .collect()
}

/// The DuckDB name of an Arrow type.
pub fn duckdb_type(data_type: &DataType) -> String {
    let name = match data_type {
        DataType::Boolean => "BOOLEAN",
        DataType::Int8 => "TINYINT",
        DataType::Int16 => "SMALLINT",
        DataType::Int32 => "INTEGER",
        DataType::Int64 => "BIGINT",
        DataType::UInt8 => "UTINYINT",
        DataType::UInt16 => "USMALLINT",
        DataType::UInt32 => "UINTEGER",
        DataType::UInt64 => "UBIGINT",
        DataType::Float16 | DataType::Float32 => "FLOAT",
        DataType::Float64 => "DOUBLE",
        DataType::Null | DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => "VARCHAR",
        DataType::Binary
        | DataType::LargeBinary
        | DataType::BinaryView
        | DataType::FixedSizeBinary(_) => "BLOB",
        DataType::Date32 => "DATE",
        DataType::Date64 => "TIMESTAMP_MS",
        DataType::Time32(_) | DataType::Time64(_) => "TIME",
        DataType::Timestamp(_, Some(_)) => "TIMESTAMP WITH TIME ZONE",
        DataType::Timestamp(TimeUnit::Nanosecond, None) => "TIMESTAMP_NS",
        DataType::Timestamp(_, None) => "TIMESTAMP",
        DataType::Duration(_)
        | DataType::Interval(
            IntervalUnit::YearMonth | IntervalUnit::DayTime | IntervalUnit::MonthDayNano,
        ) => "INTERVAL",
        DataType::Decimal32(precision, scale)
        | DataType::Decimal64(precision, scale)
        | DataType::Decimal128(precision, scale)
        | DataType::Decimal256(precision, scale) => {
            // DuckDB reads wider ones as DOUBLE.
            return if *precision <= 38 {
                format!("DECIMAL({precision},{scale})")
            } else {
                "DOUBLE".into()
            };
        }
        DataType::Dictionary(_, values) => return duckdb_type(values),
        DataType::RunEndEncoded(_, values) => return duckdb_type(values.data_type()),
        DataType::List(item)
        | DataType::LargeList(item)
        | DataType::ListView(item)
        | DataType::LargeListView(item)
        | DataType::FixedSizeList(item, _) => {
            return format!("{}[]", duckdb_type(item.data_type()));
        }
        DataType::Struct(fields) => {
            let fields = fields
                .iter()
                .map(|f| (f.name().as_str(), duckdb_type(f.data_type())));
            return struct_type(fields);
        }
        DataType::Map(entries, _) => {
            if let DataType::Struct(pair) = entries.data_type()
                && let [key, value] = &pair[..]
            {
                let (key, value) = (key.data_type(), value.data_type());
                return format!("MAP({}, {})", duckdb_type(key), duckdb_type(value));
            }
            "MAP"
        }
        DataType::Union(..) => "UNION",
    };
    name.into()
}

fn struct_type<'a>(fields: impl Iterator<Item = (&'a str, String)>) -> String {
    let fields: Vec<_> = fields
        .map(|(name, kind)| {
            let plain = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if plain {
                format!("{name} {kind}")
            } else {
                format!("\"{}\" {kind}", name.replace('"', "\"\""))
            }
        })
        .collect();
    format!("STRUCT({})", fields.join(", "))
}

/// The types a value of text can be read as, one bit each.
mod text {
    pub const BIGINT: u8 = 1;
    pub const DOUBLE: u8 = 2;
    pub const BOOLEAN: u8 = 4;
    pub const DATE: u8 = 8;
    pub const TIMESTAMP: u8 = 16;
    pub const TIMESTAMP_TZ: u8 = 32;
    pub const ALL: u8 = 63;
}

fn text_types(value: &str) -> u8 {
    let bytes = value.as_bytes();
    match bytes.first() {
        Some(b'0'..=b'9' | b'-' | b'.') => {
            let number = number_types(bytes);
            if number != 0 {
                return number;
            }
            time_types(bytes)
        }
        Some(b't' | b'T' | b'f' | b'F')
            if value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("false") =>
        {
            text::BOOLEAN
        }
        _ => 0,
    }
}

fn number_types(bytes: &[u8]) -> u8 {
    fn digits(bytes: &[u8]) -> (&[u8], &[u8]) {
        bytes.split_at(bytes.iter().take_while(|b| b.is_ascii_digit()).count())
    }
    let unsigned = bytes.strip_prefix(b"-").unwrap_or(bytes);
    let (whole, rest) = digits(unsigned);
    if whole.len() > 1 && whole[0] == b'0' {
        return 0;
    }
    if rest.is_empty() && !whole.is_empty() {
        let fits = std::str::from_utf8(bytes).is_ok_and(|s| s.parse::<i64>().is_ok());
        // Longer ones are identifiers, and a DOUBLE would lose digits.
        return if fits { text::BIGINT | text::DOUBLE } else { 0 };
    }
    let (fraction, rest) = match rest.strip_prefix(b".") {
        Some(rest) => digits(rest),
        None => (&b""[..], rest),
    };
    if whole.is_empty() && fraction.is_empty() {
        return 0;
    }
    let ok = match rest {
        [] => true,
        [b'e' | b'E', exponent @ ..] => {
            let exponent = exponent
                .strip_prefix(b"-")
                .or(exponent.strip_prefix(b"+"))
                .unwrap_or(exponent);
            !exponent.is_empty() && digits(exponent).1.is_empty()
        }
        _ => false,
    };
    if ok { text::DOUBLE } else { 0 }
}

fn time_types(bytes: &[u8]) -> u8 {
    fn number(bytes: &[u8]) -> Option<u32> {
        bytes.iter().try_fold(0, |n, b| {
            b.is_ascii_digit().then(|| n * 10 + u32::from(b - b'0'))
        })
    }
    fn date(bytes: &[u8]) -> Option<()> {
        let [y0, y1, y2, y3, b'-', m0, m1, b'-', d0, d1] = *bytes else {
            return None;
        };
        let year = number(&[y0, y1, y2, y3])?;
        chrono::NaiveDate::from_ymd_opt(year as i32, number(&[m0, m1])?, number(&[d0, d1])?)
            .map(drop)
    }
    /// What follows the time of day.
    fn time(bytes: &[u8]) -> Option<&[u8]> {
        let (clock, rest) = bytes.split_at_checked(8)?;
        let [h0, h1, b':', m0, m1, b':', s0, s1] = *clock else {
            return None;
        };
        let valid = number(&[h0, h1])? < 24 && number(&[m0, m1])? < 60 && number(&[s0, s1])? <= 60;
        let rest = match rest.strip_prefix(b".") {
            Some(fraction) => {
                let digits = fraction.iter().take_while(|b| b.is_ascii_digit()).count();
                (digits > 0).then(|| &fraction[digits..])?
            }
            None => rest,
        };
        valid.then_some(rest)
    }
    let Some((day, rest)) = bytes.split_at_checked(10) else {
        return 0;
    };
    if date(day).is_none() {
        return 0;
    }
    match rest {
        [] => text::DATE | text::TIMESTAMP,
        [b'T' | b' ', rest @ ..] => match time(rest) {
            Some([]) => text::TIMESTAMP,
            Some([b'Z']) => text::TIMESTAMP_TZ,
            Some([b'+' | b'-', h0, h1, b':', m0, m1])
                if number(&[*h0, *h1]).is_some_and(|h| h < 24)
                    && number(&[*m0, *m1]).is_some_and(|m| m < 60) =>
            {
                text::TIMESTAMP_TZ
            }
            _ => 0,
        },
        _ => 0,
    }
}

fn text_type_name(types: u8) -> &'static str {
    [
        (text::BIGINT, "BIGINT"),
        (text::DOUBLE, "DOUBLE"),
        (text::BOOLEAN, "BOOLEAN"),
        (text::DATE, "DATE"),
        (text::TIMESTAMP, "TIMESTAMP"),
        (text::TIMESTAMP_TZ, "TIMESTAMP WITH TIME ZONE"),
    ]
    .into_iter()
    .find(|(bit, _)| types & bit != 0)
    .map_or("VARCHAR", |(_, name)| name)
}

fn delimited(format: Format, delimiter: u8, reader: impl Read) -> Result<Measured, String> {
    // Refuses rows of another length than the header.
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .buffer_capacity(256 * 1024)
        .from_reader(reader);
    let header = reader.headers().map_err(|e| e.to_string())?.clone();
    if header.is_empty() {
        return Err("it is empty".into());
    }
    let mut types = vec![(false, text::ALL); header.len()];
    let (mut record, mut rows) = (csv::StringRecord::new(), 0);
    while reader.read_record(&mut record).map_err(|e| e.to_string())? {
        rows += 1;
        for (value, (seen, types)) in record.iter().zip(&mut types) {
            if !value.is_empty() {
                *seen = true;
                if *types != 0 {
                    *types &= text_types(value);
                }
            }
        }
    }
    let columns = header
        .iter()
        .zip(types)
        .map(|(name, (seen, types))| Column {
            name: name.into(),
            column_type: text_type_name(if seen { types } else { 0 }).into(),
        });
    Ok(Measured::table(format, rows, columns.collect()))
}

fn arrow(mut reader: impl Read) -> Result<Measured, String> {
    // A file is its signature, padding, and then the stream format, with a footer after its end.
    reader
        .read_exact(&mut [0; 8])
        .map_err(|e: io::Error| e.to_string())?;
    let reader = arrow_ipc::reader::StreamReader::try_new(BufReader::new(reader), None)
        .map_err(|e| e.to_string())?;
    let columns = columns(reader.schema().fields().iter());
    let mut rows = 0;
    for batch in reader {
        rows += batch.map_err(|e| e.to_string())?.num_rows() as u64;
    }
    Ok(Measured::table(Format::Arrow, rows, columns))
}

/// The type of a JSON value, widened by every value seen.
#[derive(Debug, Default)]
enum Json {
    #[default]
    Null,
    Boolean,
    Bigint,
    Double,
    Varchar,
    List(Box<Json>),
    Struct(Fields),
    Mixed,
}

#[derive(Debug, Default)]
struct Fields {
    /// In first-seen order.
    list: Vec<(String, Json)>,
    index: HashMap<String, usize>,
}

impl Json {
    fn scalar(&mut self, other: Json) {
        *self = match (std::mem::take(self), other) {
            (Json::Null, new) => new,
            (Json::Boolean, Json::Boolean) => Json::Boolean,
            (Json::Bigint, Json::Bigint) => Json::Bigint,
            (Json::Bigint | Json::Double, Json::Bigint | Json::Double) => Json::Double,
            (Json::Varchar, Json::Varchar) => Json::Varchar,
            _ => Json::Mixed,
        };
    }

    fn name(&self) -> String {
        match self {
            Json::Null | Json::Mixed => "JSON".into(),
            Json::Boolean => "BOOLEAN".into(),
            Json::Bigint => "BIGINT".into(),
            Json::Double => "DOUBLE".into(),
            Json::Varchar => "VARCHAR".into(),
            Json::List(item) => format!("{}[]", item.name()),
            Json::Struct(fields) if fields.list.is_empty() => "JSON".into(),
            Json::Struct(fields) => struct_type(
                fields
                    .list
                    .iter()
                    .map(|(name, kind)| (&**name, kind.name())),
            ),
        }
    }

    fn columns(&self) -> Option<Vec<Column>> {
        let Json::Struct(fields) = self else {
            return None;
        };
        let columns = fields.list.iter().map(|(name, kind)| Column {
            name: name.clone(),
            column_type: kind.name(),
        });
        Some(columns.collect())
    }
}

/// Widens a type by the value being parsed, without building the value.
struct Widen<'a> {
    kind: &'a mut Json,
    top: bool,
}

impl<'de> DeserializeSeed<'de> for Widen<'_> {
    type Value = ();
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Widen<'_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        self.kind.scalar(Json::Boolean);
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        self.kind.scalar(Json::Bigint);
        Ok(())
    }
    fn visit_u64<E>(self, value: u64) -> Result<(), E> {
        self.kind.scalar(if i64::try_from(value).is_ok() {
            Json::Bigint
        } else {
            Json::Double
        });
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        self.kind.scalar(Json::Double);
        Ok(())
    }
    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        self.kind.scalar(Json::Varchar);
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        match self.kind {
            Json::Null => *self.kind = Json::List(Box::default()),
            Json::List(_) => {}
            _ => *self.kind = Json::Mixed,
        }
        if let Json::List(item) = self.kind {
            while seq
                .next_element_seed(Widen {
                    kind: item,
                    top: false,
                })?
                .is_some()
            {}
        }
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        match self.kind {
            Json::Null => *self.kind = Json::Struct(Fields::default()),
            Json::Struct(_) => {}
            _ => *self.kind = Json::Mixed,
        }
        let limit = if self.top { MAX_COLUMNS + 1 } else { MAX_KEYS };
        let mut overflow = false;
        if let Json::Struct(fields) = self.kind {
            while let Some(key) = map.next_key::<String>()? {
                let at = match fields.index.get(&key) {
                    Some(at) => *at,
                    None if fields.list.len() == limit => {
                        overflow = true;
                        map.next_value::<IgnoredAny>()?;
                        if self.top {
                            continue;
                        }
                        break;
                    }
                    None => {
                        fields.index.insert(key.clone(), fields.list.len());
                        fields.list.push((key, Json::Null));
                        fields.list.len() - 1
                    }
                };
                map.next_value_seed(Widen {
                    kind: &mut fields.list[at].1,
                    top: false,
                })?;
            }
        }
        if overflow && !self.top {
            *self.kind = Json::Mixed;
        }
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(())
    }
}

fn json_lines(reader: impl Read) -> Result<Measured, String> {
    let mut reader = BufReader::with_capacity(256 * 1024, reader);
    let (mut line, mut rows, mut number) = (Vec::new(), 0, 0);
    let mut kind = Json::default();
    loop {
        line.clear();
        if reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?
            == 0
        {
            break;
        }
        number += 1;
        let line = line.trim_ascii();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(b"{") {
            return Err(format!("line {number} is not an object"));
        }
        let mut parser = serde_json::Deserializer::from_slice(line);
        let widen = Widen {
            kind: &mut kind,
            top: true,
        };
        widen
            .deserialize(&mut parser)
            .and_then(|()| parser.end())
            .map_err(|e| format!("line {number}: {e}"))?;
        rows += 1;
    }
    if rows == 0 {
        return Err("it is empty".into());
    }
    let columns = kind.columns().unwrap_or_default();
    Ok(Measured::table(Format::Jsonl, rows, columns))
}

/// A list of objects is a table. Any other JSON is just JSON.
fn json(reader: impl Read) -> Result<Measured, String> {
    struct Rows<'a> {
        kind: &'a mut Json,
        rows: &'a mut Option<u64>,
    }
    impl<'de> Visitor<'de> for Rows<'_> {
        type Value = ();
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a JSON value")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            let mut rows = 0;
            while seq
                .next_element_seed(Widen {
                    kind: self.kind,
                    top: true,
                })?
                .is_some()
            {
                rows += 1;
            }
            *self.rows = Some(rows);
            Ok(())
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(())
        }
        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }
        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }
        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            Ok(())
        }
        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            Ok(())
        }
        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            Ok(())
        }
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
    }
    let (mut kind, mut rows) = (Json::default(), None);
    let reader = BufReader::with_capacity(256 * 1024, reader);
    let mut parser = serde_json::Deserializer::from_reader(reader);
    de::Deserializer::deserialize_any(
        &mut parser,
        Rows {
            kind: &mut kind,
            rows: &mut rows,
        },
    )
    .and_then(|()| parser.end())
    .map_err(|e| e.to_string())?;
    Ok(match (rows, kind.columns()) {
        (Some(rows), Some(columns)) => Measured::table(Format::Json, rows, columns),
        _ => Measured {
            format: Some(Format::Json),
            ..Measured::default()
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn types(measured: &Measured) -> Vec<(&str, &str)> {
        let columns = measured.schema.as_deref().unwrap_or_default();
        columns
            .iter()
            .map(|c| (c.name.as_str(), c.column_type.as_str()))
            .collect()
    }

    #[test]
    fn text_values() {
        let name = |values: &[&str]| {
            text_type_name(values.iter().fold(text::ALL, |all, v| all & text_types(v)))
        };
        assert_eq!(name(&["1", "-2", "0"]), "BIGINT");
        assert_eq!(name(&["1", "2.5", "-.5", "1e-9", "3."]), "DOUBLE");
        assert_eq!(name(&["02134", "10001"]), "VARCHAR");
        assert_eq!(name(&["+1"]), "VARCHAR");
        assert_eq!(name(&["99999999999999999999"]), "VARCHAR");
        assert_eq!(name(&["true", "FALSE"]), "BOOLEAN");
        assert_eq!(name(&["true", "1"]), "VARCHAR");
        assert_eq!(name(&["2026-12-23"]), "DATE");
        assert_eq!(name(&["2026-02-30"]), "VARCHAR");
        assert_eq!(name(&["2026-12-23", "2026-12-23 10:00:00.5"]), "TIMESTAMP");
        assert_eq!(
            name(&["2026-12-23T10:00:00Z", "2026-12-23T10:00:00+02:00"]),
            "TIMESTAMP WITH TIME ZONE"
        );
        assert_eq!(name(&["2026-12-23T10:00:00Z", "2026-12-23"]), "VARCHAR");
        for odd in ["-", ".", "1.2.3", "1e", "2026-12-23T", "12:00", "é026-12-2"] {
            assert_eq!(name(&[odd]), "VARCHAR", "{odd}");
        }
    }

    #[test]
    fn csv() {
        let data = "\u{feff}zip,n,day,empty\n02134,1,2026-01-01,\n10001,,2026-01-02,\n";
        let measured = measure(Format::Csv, data.as_bytes());
        assert_eq!(
            (measured.format, measured.rows),
            (Some(Format::Csv), Some(2))
        );
        assert_eq!(
            types(&measured),
            [
                ("zip", "VARCHAR"),
                ("n", "BIGINT"),
                ("day", "DATE"),
                ("empty", "VARCHAR")
            ]
        );
        // The type holds for the last row too.
        let long = format!("n\n{}x\n", "1\n".repeat(100_000));
        assert_eq!(
            types(&measure(Format::Csv, long.as_bytes())),
            [("n", "VARCHAR")]
        );
        assert_eq!(
            types(&measure(Format::Tsv, &b"a\tb\n1\t\"x\ty\"\n"[..])).len(),
            2
        );

        for bad in [&b""[..], b"a,b\n1\n", b"a\n\xff\xfe\n"] {
            let measured = measure(Format::Csv, bad);
            assert!(measured.format.is_none() && measured.problem.is_some());
        }
    }

    #[test]
    fn json_files() {
        let lines = concat!(
            r#"{"b": 1, "a": "2026-01-01", "tags": ["x"], "at": {"lat": 1, "my lon": 2.5}, "n": null}"#,
            "\n\n",
            r#"{"b": 2.5, "c": true, "tags": [], "at": {"lat": 2}, "a": 5}"#,
        );
        let measured = measure(Format::Jsonl, lines.as_bytes());
        assert_eq!(measured.rows, Some(2));
        assert_eq!(
            types(&measured),
            [
                ("b", "DOUBLE"),
                ("a", "JSON"),
                ("tags", "VARCHAR[]"),
                ("at", "STRUCT(lat BIGINT, \"my lon\" DOUBLE)"),
                ("n", "JSON"),
                ("c", "BOOLEAN")
            ]
        );
        let array = br#"[{"a": 1}, {"a": 2}]"#;
        let measured = measure(Format::Json, &array[..]);
        assert_eq!(
            (measured.rows, types(&measured)),
            (Some(2), vec![("a", "BIGINT")])
        );
        let object = measure(Format::Json, &br#"{"type": "FeatureCollection"}"#[..]);
        assert_eq!(
            (object.format, object.rows, object.schema),
            (Some(Format::Json), None, None)
        );
        assert!(measure(Format::Json, &b"[{\"a\": 1}"[..]).format.is_none());
        assert!(
            measure(Format::Jsonl, &b"{\"a\": 1} {\"a\": 2}"[..])
                .format
                .is_none()
        );
        assert!(measure(Format::Jsonl, &array[..]).format.is_none());

        // An object with ever new keys is a map, not a struct of thousands of fields.
        let keys: Vec<_> = (0..500).map(|n| format!("\"k{n}\": {n}")).collect();
        let wide = format!("{{\"m\": {{{}}}}}", keys.join(", "));
        assert_eq!(
            types(&measure(Format::Jsonl, wide.as_bytes())),
            [("m", "JSON")]
        );
    }

    #[test]
    fn detects_by_contents() {
        assert_eq!(detect("x.bin", b"PAR1...."), Some(Format::Parquet));
        assert_eq!(detect("x.parquet", b"not it"), None);
        assert_eq!(detect("x.csv", b"a,b"), Some(Format::Csv));
        assert_eq!(detect("README", b"a,b"), None);
    }

    #[test]
    fn hashes_while_measuring() {
        let data = format!("n\n{}", "12345678\n".repeat(400_000));
        let size = data.len() as u64;
        let (hashes, measured) =
            hash_and_measure(data.as_bytes(), size, Some(Format::Csv)).unwrap();
        assert_eq!(hashes, hash_reader(data.as_bytes(), size).unwrap());
        assert_eq!(measured.rows, Some(400_000));
        // Measuring that gives up early does not disturb hashing.
        let bad = format!("a,b\n1\n{data}");
        let size = bad.len() as u64;
        let (hashes, measured) = hash_and_measure(bad.as_bytes(), size, Some(Format::Csv)).unwrap();
        assert_eq!(hashes.sha256, crate::Sha256::of(bad.as_bytes()));
        assert!(measured.format.is_none());
    }

    #[test]
    fn type_names() {
        let list = DataType::List(std::sync::Arc::new(arrow_schema::Field::new(
            "item",
            DataType::Decimal128(10, 2),
            true,
        )));
        assert_eq!(duckdb_type(&list), "DECIMAL(10,2)[]");
        let utc = DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into()));
        assert_eq!(duckdb_type(&utc), "TIMESTAMP WITH TIME ZONE");
    }
}
