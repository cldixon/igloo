//! What the browser shows and how it reacts, without a terminal or a network.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// Something that can be opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Datasets,
    /// A dataset and a folder in it, `""` for the top one.
    Folder(String, String),
    File(String, String),
}

/// Something to fetch. The answer carries the same `id`, so that a late one is recognised.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Work {
    pub id: u64,
    pub target: Target,
}

#[derive(Debug)]
pub enum Message {
    Key(KeyEvent),
    Redraw,
    Loaded {
        id: u64,
        result: Result<Contents, String>,
    },
}

/// A line of a list. The cells are safe to print.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub cells: [String; 3],
    pub target: Target,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Contents {
    Rows(Vec<Row>),
    Text(String),
}

pub struct Screen {
    pub title: String,
    id: u64,
    /// `None` while it loads.
    pub contents: Option<Result<Contents, String>>,
    /// Only rows with this in them are shown.
    pub filter: String,
    pub selected: usize,
    pub scroll: (u16, u16),
}

impl Screen {
    /// The rows that match the filter.
    pub fn rows(&self) -> Vec<&Row> {
        let Some(Ok(Contents::Rows(rows))) = &self.contents else {
            return vec![];
        };
        let filter = self.filter.to_lowercase();
        let matches = |row: &&Row| {
            let mut cells = row.cells.iter();
            cells.any(|cell| cell.to_lowercase().contains(&filter))
        };
        rows.iter().filter(matches).collect()
    }

    fn is_text(&self) -> bool {
        matches!(self.contents, Some(Ok(Contents::Text(_))))
    }
}

pub struct App {
    /// The last one is shown, and the others are behind it. Never empty.
    screens: Vec<Screen>,
    /// Keys go into the filter.
    pub typing: bool,
    pub quit: bool,
    last_id: u64,
}

impl App {
    pub fn new(title: String) -> (Self, Work) {
        let mut app = Self {
            screens: vec![],
            typing: false,
            quit: false,
            last_id: 0,
        };
        let work = app.open(title, Target::Datasets);
        (app, work)
    }

    pub fn screen(&mut self) -> &mut Screen {
        self.screens.last_mut().expect("there is always one")
    }

    fn open(&mut self, title: String, target: Target) -> Work {
        self.last_id += 1;
        let id = self.last_id;
        self.screens.push(Screen {
            title,
            id,
            contents: None,
            filter: String::new(),
            selected: 0,
            scroll: (0, 0),
        });
        Work { id, target }
    }

    /// React to something. Returns work to start.
    pub fn update(&mut self, message: Message) -> Option<Work> {
        match message {
            Message::Redraw => None,
            Message::Key(key) => self.key(key),
            Message::Loaded { id, result } => {
                // Otherwise the user has gone back meanwhile.
                if let Some(screen) = self.screens.iter_mut().find(|screen| screen.id == id) {
                    screen.contents = Some(result);
                }
                None
            }
        }
    }

    fn key(&mut self, key: KeyEvent) -> Option<Work> {
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            self.quit |= key.code == KeyCode::Char('c');
            return None;
        }
        let code = key.code;
        if self.typing {
            let screen = self.screen();
            screen.selected = 0;
            match code {
                KeyCode::Char(c) => screen.filter.push(c),
                KeyCode::Backspace => drop(screen.filter.pop()),
                KeyCode::Esc => {
                    screen.filter.clear();
                    self.typing = false;
                }
                KeyCode::Enter | KeyCode::Down => self.typing = false,
                _ => {}
            }
            return None;
        }
        let in_text = self.screen().is_text();
        match code {
            KeyCode::Char('q') => self.quit = true,
            KeyCode::Char('/') if !in_text => self.typing = true,
            KeyCode::Esc | KeyCode::Backspace => {
                if !self.screen().filter.is_empty() {
                    self.screen().filter.clear();
                } else if self.screens.len() > 1 {
                    self.screens.pop();
                } else {
                    self.quit = code == KeyCode::Esc;
                }
            }
            code if in_text => scroll(&mut self.screen().scroll, code),
            KeyCode::Left if self.screens.len() > 1 => drop(self.screens.pop()),
            KeyCode::Enter | KeyCode::Right => {
                let screen = self.screen();
                let row = (*screen.rows().get(screen.selected)?).clone();
                let title = match &row.target {
                    Target::Folder(slug, path) | Target::File(slug, path) => {
                        crate::output::line(&format!("{slug}/{path}"))
                    }
                    Target::Datasets => String::new(),
                };
                return Some(self.open(title, row.target));
            }
            code => {
                let screen = self.screen();
                let last = screen.rows().len().saturating_sub(1);
                let at = screen.selected;
                let to = match code {
                    KeyCode::Down | KeyCode::Char('j') => at + 1,
                    KeyCode::Up | KeyCode::Char('k') => at.saturating_sub(1),
                    KeyCode::PageDown => at + 10,
                    KeyCode::PageUp => at.saturating_sub(10),
                    KeyCode::Home => 0,
                    KeyCode::End => last,
                    _ => at,
                };
                screen.selected = to.min(last);
            }
        }
        None
    }

    /// The keys that do something now.
    pub fn help(&mut self) -> &'static str {
        if self.typing {
            "Type to filter   Enter to the list   Esc clear"
        } else if self.screen().is_text() {
            "↑↓←→ scroll   Esc back   q quit"
        } else {
            "↑↓ choose   Enter open   / filter   Esc back   q quit"
        }
    }
}

fn scroll((down, right): &mut (u16, u16), code: KeyCode) {
    match code {
        KeyCode::Down | KeyCode::Char('j') => *down = down.saturating_add(1),
        KeyCode::Up | KeyCode::Char('k') => *down = down.saturating_sub(1),
        KeyCode::PageDown => *down = down.saturating_add(20),
        KeyCode::PageUp => *down = down.saturating_sub(20),
        KeyCode::Home => (*down, *right) = (0, 0),
        KeyCode::Right | KeyCode::Char('l') => *right = right.saturating_add(8),
        KeyCode::Left | KeyCode::Char('h') => *right = right.saturating_sub(8),
        _ => {}
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn press(app: &mut App, code: KeyCode) -> Option<Work> {
        app.update(Message::Key(KeyEvent::new(code, KeyModifiers::NONE)))
    }

    fn row(name: &str, target: Target) -> Row {
        Row {
            cells: [name.into(), "1 file".into(), "About".into()],
            target,
        }
    }

    pub fn with_datasets() -> App {
        let (mut app, work) = App::new("Maya's data".into());
        assert_eq!(work.target, Target::Datasets);
        let dataset = |slug: &str| row(slug, Target::Folder(slug.into(), String::new()));
        let rows = vec![dataset("drafts"), dataset("flows")];
        app.update(Message::Loaded {
            id: work.id,
            result: Ok(Contents::Rows(rows)),
        });
        app
    }

    #[test]
    fn from_datasets_to_rows_and_back() {
        let mut app = with_datasets();
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Down);
        assert_eq!(app.screen().selected, 1, "stays on the last");
        let work = press(&mut app, KeyCode::Enter).unwrap();
        assert_eq!(work.target, Target::Folder("flows".into(), String::new()));
        assert_eq!(press(&mut app, KeyCode::Enter), None, "still loading");
        let file = Target::File("flows".into(), "a.csv".into());
        app.update(Message::Loaded {
            id: work.id,
            result: Ok(Contents::Rows(vec![row("a.csv", file.clone())])),
        });
        let work = press(&mut app, KeyCode::Enter).unwrap();
        assert_eq!(work.target, file);
        app.update(Message::Loaded {
            id: work.id,
            result: Ok(Contents::Text("x".into())),
        });
        press(&mut app, KeyCode::Down);
        assert_eq!(app.screen().scroll, (1, 0));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Esc);
        // Late, and for a screen that is gone.
        app.update(Message::Loaded {
            id: work.id,
            result: Err("late".into()),
        });
        assert_eq!(app.screen().rows().len(), 2);
        assert_eq!(app.screen().selected, 1, "where it was");
        press(&mut app, KeyCode::Esc);
        assert!(app.quit);
    }

    #[test]
    fn filtering() {
        let mut app = with_datasets();
        press(&mut app, KeyCode::Char('/'));
        for c in "FLOq".chars() {
            press(&mut app, KeyCode::Char(c));
        }
        assert!(!app.quit, "q is a letter here");
        press(&mut app, KeyCode::Backspace);
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.screen().rows().len(), 1);
        let work = press(&mut app, KeyCode::Enter).unwrap();
        assert_eq!(work.target, Target::Folder("flows".into(), String::new()));
    }
}
