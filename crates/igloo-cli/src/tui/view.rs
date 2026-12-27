//! Drawing. Follows the terminal's own colours.

use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Modifier, Style},
    text::Line,
    widgets::{Block, Borders, Paragraph, Row, Table, TableState, Wrap},
};

use super::state::{App, Contents};

const DIM: Style = Style::new().add_modifier(Modifier::DIM);

pub fn draw(frame: &mut Frame, app: &mut App) {
    let rows = [Constraint::Min(0), Constraint::Length(1)];
    let [middle, bottom] = Layout::vertical(rows).areas(frame.area());
    let help = app.help();
    let typing = app.typing;
    let screen = app.screen();

    let mut title = format!(" {} ", screen.title);
    if typing || !screen.filter.is_empty() {
        let cursor = if typing { "_" } else { "" };
        title += &format!("/ {}{cursor} ", screen.filter);
    }
    let block = Block::new().borders(Borders::ALL).title(title);
    match &screen.contents {
        None => say(frame, "Loading…", block, middle),
        Some(Err(error)) => say(frame, error, block, middle),
        Some(Ok(Contents::Text(text))) => {
            let lines: Vec<_> = text.lines().map(Line::raw).collect();
            // Not past the end.
            let height = middle.height.saturating_sub(2);
            let most = u16::try_from(lines.len()).unwrap_or(u16::MAX);
            screen.scroll.0 = screen.scroll.0.min(most.saturating_sub(height));
            let widest = lines.iter().map(Line::width).max().unwrap_or(0);
            let most = u16::try_from(widest).unwrap_or(u16::MAX);
            let width = middle.width.saturating_sub(2);
            screen.scroll.1 = screen.scroll.1.min(most.saturating_sub(width));
            let text = Paragraph::new(lines).scroll(screen.scroll).block(block);
            frame.render_widget(text, middle);
        }
        Some(Ok(Contents::Rows(_))) => {
            let rows = screen.rows();
            if rows.is_empty() {
                say(frame, "Nothing here.", block, middle);
            } else {
                let rows = rows
                    .iter()
                    .map(|row| Row::new(row.cells.each_ref().map(|c| &**c)));
                let widths = [
                    Constraint::Fill(2),
                    Constraint::Length(30),
                    Constraint::Fill(2),
                ];
                let table = Table::new(rows, widths)
                    .column_spacing(2)
                    .row_highlight_style(Style::new().add_modifier(Modifier::REVERSED))
                    .block(block);
                let mut state = TableState::new().with_selected(screen.selected);
                frame.render_stateful_widget(table, middle, &mut state);
            }
        }
    }
    frame.render_widget(Line::styled(format!(" {help}"), DIM), bottom);
}

fn say(frame: &mut Frame, text: &str, block: Block<'_>, area: Rect) {
    let paragraph = Paragraph::new(text).wrap(Wrap { trim: true });
    frame.render_widget(paragraph.block(block), area);
}

#[cfg(test)]
mod tests {
    use ratatui::{Terminal, backend::TestBackend, crossterm::event::KeyCode};

    use super::{super::state::tests::*, *};

    #[test]
    fn draws_a_list() {
        let mut app = with_datasets();
        let mut terminal = Terminal::new(TestBackend::new(80, 6)).unwrap();
        let mut screen = |app: &mut App| {
            terminal.draw(|frame| draw(frame, app)).unwrap();
            terminal.backend().to_string()
        };
        let text = screen(&mut app);
        assert!(
            text.contains("Maya's data") && text.contains("drafts"),
            "{text}"
        );
        press(&mut app, KeyCode::Char('/'));
        press(&mut app, KeyCode::Char('x'));
        let text = screen(&mut app);
        assert!(
            text.contains("/ x_") && text.contains("Nothing here"),
            "{text}"
        );
    }
}
