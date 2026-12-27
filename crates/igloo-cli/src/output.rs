//! Printing. Names, descriptions, columns and cells may have been written by strangers, so whatever
//! a terminal would act on is taken out before they are shown.

use std::io::{self, Write};

use anyhow::Result;
use serde::Serialize;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Write to standard output. Ends the program quietly when nobody reads it any more, as in
/// `igloo ls x | head`.
pub fn write(bytes: &[u8]) -> Result<()> {
    let mut out = io::stdout().lock();
    match out.write_all(bytes).and_then(|()| out.flush()) {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => std::process::exit(0),
        result => Ok(result?),
    }
}

pub fn print(text: impl AsRef<str>) -> Result<()> {
    let text = text.as_ref();
    let newline = if text.is_empty() || text.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    write(format!("{text}{newline}").as_bytes())
}

pub fn print_json(value: &impl Serialize) -> Result<()> {
    print(serde_json::to_string_pretty(value)?)
}

/// For things beside the result: hints and warnings.
pub fn note(text: impl AsRef<str>) {
    // Nothing to be done if standard error is closed.
    let _ = writeln!(io::stderr().lock(), "{}", text.as_ref());
}

/// One line, without control characters or anything that reorders or hides text.
pub fn line(text: &str) -> String {
    clean(text, false)
}

/// Like [`line()`], but keeps line breaks.
pub fn paragraph(text: &str) -> String {
    clean(text, true)
}

fn clean(text: &str, breaks: bool) -> String {
    text.chars()
        .filter_map(|c| match c {
            '\n' if breaks => Some(c),
            '\n' | '\t' => Some(' '),
            c if c.is_control() => None,
            // Bidirectional overrides and isolates, zero-width characters, and tags.
            '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' => None,
            '\u{feff}' | '\u{e0000}'..='\u{e007f}' => None,
            c => Some(c),
        })
        .collect()
}

/// Cut to a width in terminal cells.
pub fn shorten(text: &str, width: usize) -> String {
    if text.width() <= width {
        return text.into();
    }
    let mut used = 1;
    let mut short: String = text
        .chars()
        .take_while(|c| {
            used += c.width().unwrap_or(0);
            used <= width
        })
        .collect();
    short.push('…');
    short
}

pub fn bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["kB", "MB", "GB", "TB", "PB"];
    if n < 1000 {
        return format!("{n} B");
    }
    let mut value = n as f64;
    let mut unit = "";
    for name in UNITS {
        // So that 999,960 is "1.0 MB", not "1000.0 kB".
        if value < 999.95 {
            break;
        }
        (value, unit) = (value / 1000.0, name);
    }
    format!("{value:.1} {unit}")
}

/// `1,234,567`.
pub fn number(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// `1 file`, `2 files`.
pub fn count(n: u64, what: &str) -> String {
    format!("{} {what}{}", number(n), if n == 1 { "" } else { "s" })
}

/// The width to fit into, or `None` when the output is not a terminal.
pub fn terminal_width() -> Option<usize> {
    let size = terminal_size::terminal_size_of(io::stdout());
    size.map(|(width, _)| width.0.into())
}

/// Which way a column is aligned.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Left,
    Right,
}

/// Rows with a heading, cut to fit a terminal. Cells must be clean.
pub fn grid(headings: &[(&str, Align)], rows: Vec<Vec<String>>) -> String {
    grid_within(terminal_width(), headings, rows)
}

/// The same for a width. `None` cuts nothing.
pub fn grid_within(
    width: Option<usize>,
    headings: &[(&str, Align)],
    mut rows: Vec<Vec<String>>,
) -> String {
    /// The widest a cell gets on a terminal.
    const CELL: usize = 48;
    rows.insert(0, headings.iter().map(|(name, _)| (*name).into()).collect());
    let aligns: Vec<_> = headings.iter().map(|(_, align)| *align).collect();
    let Some(width) = width else {
        return table(&aligns, &rows);
    };
    let last = headings.len().saturating_sub(1);
    for row in &mut rows {
        for cell in &mut row[..last] {
            *cell = shorten(cell, CELL);
        }
    }
    let text = table(&aligns, &rows);
    text.lines()
        .map(|line| shorten(line, width) + "\n")
        .collect()
}

/// Lay out rows in columns, two spaces apart. No trailing spaces.
fn table(aligns: &[Align], rows: &[Vec<String>]) -> String {
    let widths: Vec<_> = (0..aligns.len())
        .map(|at| {
            let cells = rows.iter().filter_map(|row| row.get(at));
            cells.map(|cell| cell.width()).max().unwrap_or(0)
        })
        .collect();
    let mut out = String::new();
    for row in rows {
        let mut text = String::new();
        for ((cell, width), align) in row.iter().zip(&widths).zip(aligns) {
            let pad = " ".repeat(width - cell.width());
            match align {
                Align::Left => text += &format!("{cell}{pad}  "),
                Align::Right => text += &format!("{pad}{cell}  "),
            }
        }
        out += text.trim_end();
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strangers_cannot_drive_the_terminal() {
        assert_eq!(line("a\x1b[2Jb\r\n\u{202e}c\u{9b}d"), "a[2Jb cd");
        assert_eq!(paragraph("a\n\tb\x07"), "a\n b");
        assert_eq!(line("Größe 水"), "Größe 水");
    }

    #[test]
    fn numbers() {
        let cases = [
            (0, "0 B"),
            (999, "999 B"),
            (1000, "1.0 kB"),
            (999_960, "1.0 MB"),
        ];
        for (n, text) in cases {
            assert_eq!(bytes(n), text);
        }
        assert_eq!(bytes(2_500_000_000), "2.5 GB");
        assert_eq!(number(7), "7");
        assert_eq!(number(1234567), "1,234,567");
        assert_eq!(
            (count(1, "file"), count(0, "file")),
            ("1 file".into(), "0 files".into())
        );
    }

    #[test]
    fn layout() {
        let row = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
        let rows = [row("水", "1"), row("abc", "20")];
        assert_eq!(
            table(&[Align::Left, Align::Right], &rows),
            "水    1\nabc  20\n"
        );
        assert_eq!(shorten("abcdef", 4), "abc…");
        assert_eq!(shorten("水水水", 4), "水…");
        assert_eq!(shorten("abcd", 4), "abcd");
    }
}
