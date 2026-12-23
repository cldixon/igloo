//! Drawing. Follows the terminal's own colours.

use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Modifier, Style},
    text::Line,
    widgets::{Block, Borders, Paragraph, Row, Table, TableState, Tabs},
};

use super::state::{App, Load, Shown, Tab};
use crate::output::line;

const DIM: Style = Style::new().add_modifier(Modifier::DIM);
const BOLD: Style = Style::new().add_modifier(Modifier::BOLD);

pub fn draw(frame: &mut Frame, app: &mut App) {
    let rows = [
        Constraint::Length(3),
        Constraint::Min(0),
        Constraint::Length(1),
    ];
    let [top, middle, bottom] = Layout::vertical(rows).areas(frame.area());
    draw_search(frame, app, top);
    if let Some((path, contents)) = &app.preview {
        draw_preview(frame, path, contents, &mut app.scroll, middle);
    } else {
        match &app.dataset {
            Some(Load::Ready(shown)) => draw_dataset(frame, shown, app.tab, app.row, middle),
            Some(Load::Failed(error)) => say(frame, error, middle),
            Some(_) => say(frame, "Opening…", middle),
            None => draw_results(frame, app, middle),
        }
    }
    frame.render_widget(Line::styled(format!(" {}", app.help()), DIM), bottom);
}

fn say(frame: &mut Frame, text: &str, area: Rect) {
    let paragraph = Paragraph::new(text).wrap(ratatui::widgets::Wrap { trim: true });
    frame.render_widget(paragraph.block(Block::new().borders(Borders::ALL)), area);
}

fn draw_search(frame: &mut Frame, app: &App, area: Rect) {
    let title = if app.typing {
        " Search "
    } else {
        " Search ( / ) "
    };
    let block = Block::new().borders(Borders::ALL).title(title);
    let inner = block.inner(area);
    let style = if app.typing { Style::new() } else { DIM };
    // The end of a long query, where the cursor is.
    let width = usize::from(inner.width.saturating_sub(1));
    let skip = app.query.chars().count().saturating_sub(width);
    let text = Line::styled(app.query.chars().skip(skip).collect::<String>(), style);
    if app.typing {
        let x = inner.x + (text.width() as u16).min(inner.width.saturating_sub(1));
        frame.set_cursor_position((x, inner.y));
    }
    frame.render_widget(Paragraph::new(text).block(block), area);
}

/// A list with one row chosen, scrolled so that it can be seen.
fn draw_table(
    frame: &mut Frame,
    rows: Vec<Row<'_>>,
    widths: Vec<Constraint>,
    chosen: usize,
    block: Block<'_>,
    area: Rect,
) {
    let table = Table::new(rows, widths)
        .column_spacing(2)
        .row_highlight_style(Style::new().add_modifier(Modifier::REVERSED))
        .block(block);
    let mut state = TableState::new().with_selected(chosen);
    frame.render_stateful_widget(table, area, &mut state);
}

fn draw_results(frame: &mut Frame, app: &App, area: Rect) {
    let results = match &app.results {
        Load::Ready(results) => results,
        _ => return say(frame, "Searching…", area),
    };
    let title = match &app.search_error {
        Some(error) => format!(" The main site could not be searched: {error} "),
        None => format!(
            " {} ",
            crate::output::count(results.len() as u64, "dataset")
        ),
    };
    if results.is_empty() {
        let text = app.search_error.as_deref().unwrap_or("Nothing found.");
        return say(frame, text, area);
    }
    let rows = results.iter().map(|found| {
        let mark = if found.private { "private" } else { "" };
        Row::new([found.name.as_str(), &found.size, mark, &found.about])
    });
    let widths = vec![
        Constraint::Fill(2),
        Constraint::Length(9),
        Constraint::Length(7),
        Constraint::Fill(3),
    ];
    let block = Block::new().borders(Borders::ALL).title(title);
    draw_table(frame, rows.collect(), widths, app.selected, block, area);
}

fn draw_dataset(frame: &mut Frame, shown: &Shown, tab: Tab, row: usize, area: Rect) {
    let rows = [
        Constraint::Length(2),
        Constraint::Length(1),
        Constraint::Min(0),
    ];
    let [heading, tabs, list] = Layout::vertical(rows).areas(area);
    let mut first = shown.name.clone();
    if !shown.heading.is_empty() {
        first += &format!(": {}", shown.heading);
    }
    let lines = vec![
        Line::styled(format!(" {first}"), BOLD),
        Line::raw(format!(" {}", shown.facts)),
    ];
    frame.render_widget(Paragraph::new(lines), heading);
    let titles = Tab::ALL.map(|tab| match tab {
        Tab::Files => format!("Files {}", shown.files.len()),
        Tab::Columns => format!("Columns {}", shown.columns.len()),
        Tab::Versions => format!("Versions {}", shown.versions.len()),
    });
    let at = Tab::ALL.iter().position(|each| *each == tab);
    let style = Style::new().add_modifier(Modifier::BOLD | Modifier::UNDERLINED);
    frame.render_widget(Tabs::new(titles).select(at).highlight_style(style), tabs);

    let block = Block::new().borders(Borders::ALL);
    let (rows, widths): (Vec<_>, _) = match tab {
        Tab::Files => (
            shown
                .files
                .iter()
                .map(|file| Row::new([line(&file.path), file.size.clone(), file.rows.clone()]))
                .collect(),
            vec![
                Constraint::Fill(1),
                Constraint::Length(9),
                Constraint::Length(14),
            ],
        ),
        Tab::Columns => (
            shown
                .columns
                .iter()
                .map(|(name, kind)| Row::new([&**name, kind]))
                .collect(),
            vec![Constraint::Fill(1), Constraint::Fill(1)],
        ),
        Tab::Versions => (
            shown
                .versions
                .iter()
                .map(|version| {
                    let mark = if version.version == shown.version {
                        "*"
                    } else {
                        ""
                    };
                    let number = format!("{}{mark}", version.version);
                    Row::new([number, version.about.clone(), version.note.clone()])
                })
                .collect(),
            vec![
                Constraint::Length(6),
                Constraint::Length(36),
                Constraint::Fill(1),
            ],
        ),
    };
    draw_table(frame, rows, widths, row, block, list);
}

fn draw_preview(
    frame: &mut Frame,
    path: &str,
    contents: &Load<String>,
    scroll: &mut (u16, u16),
    area: Rect,
) {
    let text = match contents {
        Load::Ready(text) => text,
        Load::Failed(error) => return say(frame, error, area),
        _ => return say(frame, "Loading the first rows…", area),
    };
    let block = Block::new()
        .borders(Borders::ALL)
        .title(format!(" {} ", line(path)));
    let inside = block.inner(area);
    let longest = text
        .lines()
        .map(unicode_width::UnicodeWidthStr::width)
        .max()
        .unwrap_or(0);
    let most =
        |size: usize, room: u16| u16::try_from(size).unwrap_or(u16::MAX).saturating_sub(room);
    scroll.0 = scroll.0.min(most(text.lines().count(), inside.height));
    scroll.1 = scroll.1.min(most(longest, inside.width));
    frame.render_widget(
        Paragraph::new(text.as_str()).scroll(*scroll).block(block),
        area,
    );
}

#[cfg(test)]
mod tests {
    use ratatui::{Terminal, backend::TestBackend};

    use super::super::state::tests::{shown, with_results};
    use super::*;

    fn screen(app: &mut App) -> String {
        let mut terminal = Terminal::new(TestBackend::new(70, 14)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        terminal.backend().to_string()
    }

    #[test]
    fn every_screen() {
        let mut app = with_results();
        let text = screen(&mut app);
        for part in ["flows", "a.com/x", "1.0 MB", "2 datasets", "Enter open"] {
            assert!(text.contains(part), "{part}: {text}");
        }
        app.dataset = Some(Load::Ready(shown()));
        assert!(screen(&mut app).contains("README.md"));
        app.tab = Tab::Columns;
        assert!(screen(&mut app).contains("DOUBLE"));
        app.tab = Tab::Versions;
        assert!(screen(&mut app).contains("2*"));
        app.preview = Some((
            "a.csv".into(),
            Load::Ready("site  flow\nHoover  1.5\n".into()),
        ));
        app.scroll = (99, 99);
        assert!(screen(&mut app).contains("Hoover"));
        assert_eq!(app.scroll, (0, 0), "nothing to scroll to");
        app.typing = true;
        // Too small for anything, and still no panic.
        let mut tiny = Terminal::new(TestBackend::new(3, 2)).unwrap();
        tiny.draw(|frame| draw(frame, &mut app)).unwrap();
    }
}
