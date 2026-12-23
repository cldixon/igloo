//! What the browser shows and how it reacts, without a terminal or a network.

use igloo_core::{Dataset, record::VersionRecord, site::DatasetSummary};
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

use crate::commands::{cat::is_table, info::day};
use crate::output::{bytes, count, line, number};

/// Something that takes time. Its answer carries the same `id`, so that a late one is recognised.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work {
    Search {
        id: u64,
        query: String,
    },
    Open {
        id: u64,
        name: String,
    },
    Preview {
        id: u64,
        pinned: String,
        path: String,
        table: bool,
    },
}

#[derive(Debug)]
pub enum Message {
    Key(KeyEvent),
    Redraw,
    Found {
        id: u64,
        found: Vec<Found>,
        error: Option<String>,
    },
    Opened {
        id: u64,
        result: Result<Shown, String>,
    },
    Previewed {
        id: u64,
        result: Result<String, String>,
    },
}

/// A search result. All text is safe to print.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub name: String,
    pub about: String,
    pub size: String,
    pub private: bool,
}

impl Found {
    pub fn new(dataset: &DatasetSummary, private: bool) -> Self {
        let about = dataset.title.as_ref().or(dataset.description.as_ref());
        Self {
            name: line(&dataset.name),
            about: about.map_or(String::new(), |text| line(text)),
            size: dataset
                .latest
                .as_ref()
                .map_or(String::new(), |latest| bytes(latest.bytes)),
            private,
        }
    }
}

/// An opened version of a dataset. All text is safe to print, except `path`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Shown {
    pub name: String,
    pub pinned: String,
    pub heading: String,
    pub facts: String,
    pub version: u64,
    pub versions: Vec<ShownVersion>,
    pub files: Vec<ShownFile>,
    /// Name and type.
    pub columns: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ShownVersion {
    pub version: u64,
    pub about: String,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ShownFile {
    /// As it is in the manifest.
    pub path: String,
    pub size: String,
    pub rows: String,
    pub table: bool,
}

impl Shown {
    pub fn new(dataset: &Dataset, versions: &[VersionRecord]) -> Self {
        let (record, version) = (dataset.record(), dataset.version());
        let owner = dataset
            .handle()
            .map_or(dataset.owner().as_str(), |handle| handle.as_str());
        let mut facts = format!(
            "version {}, {}, {}",
            version.version,
            count(version.files, "file"),
            bytes(version.bytes)
        );
        if let Some(license) = &record.license {
            facts += &format!(", {}", line(license));
        }
        if dataset.is_private() {
            facts += ", private";
        }
        Self {
            name: format!("{owner}/{}", dataset.slug()),
            pinned: dataset.pinned().to_string(),
            heading: record.title.as_deref().map_or(String::new(), line),
            facts,
            version: version.version,
            versions: versions
                .iter()
                .map(|version| ShownVersion {
                    version: version.version,
                    about: format!(
                        "{}  {}, {}",
                        day(version.created_at.as_str()),
                        count(version.files, "file"),
                        bytes(version.bytes)
                    ),
                    note: version.note.as_deref().map_or(String::new(), line),
                })
                .collect(),
            files: dataset
                .files()
                .iter()
                .map(|file| ShownFile {
                    path: file.path.clone(),
                    size: bytes(file.size),
                    rows: file.rows.map_or(String::new(), number),
                    table: is_table(file.format),
                })
                .collect(),
            columns: version
                .columns
                .iter()
                .map(|column| (line(&column.name), line(&column.column_type)))
                .collect(),
        }
    }
}

/// Something that was asked for.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Load<T> {
    #[default]
    Nothing,
    Waiting,
    Ready(T),
    Failed(String),
}

impl<T> Load<T> {
    pub fn ready(&self) -> Option<&T> {
        match self {
            Self::Ready(value) => Some(value),
            _ => None,
        }
    }
    fn from(result: Result<T, String>) -> Self {
        result.map_or_else(Self::Failed, Self::Ready)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Files,
    Columns,
    Versions,
}

impl Tab {
    pub const ALL: [Self; 3] = [Self::Files, Self::Columns, Self::Versions];

    fn step(self, by: usize) -> Self {
        let at = Self::ALL.iter().position(|tab| *tab == self).unwrap_or(0);
        Self::ALL[(at + by) % Self::ALL.len()]
    }
}

pub struct App {
    pub query: String,
    /// Keys go into the search field.
    pub typing: bool,
    pub results: Load<Vec<Found>>,
    /// The main site could not be asked, though private datasets may still have been found.
    pub search_error: Option<String>,
    pub selected: usize,
    /// `None` while the results are shown.
    pub dataset: Option<Load<Shown>>,
    pub tab: Tab,
    pub row: usize,
    /// The file shown, and its contents.
    pub preview: Option<(String, Load<String>)>,
    pub scroll: (u16, u16),
    pub quit: bool,
    /// The newest id given out. Answers to older ones are ignored.
    id: u64,
}

impl App {
    pub fn new(query: String) -> (Self, Work) {
        let mut app = Self {
            typing: query.is_empty(),
            query,
            results: Load::Nothing,
            search_error: None,
            selected: 0,
            dataset: None,
            tab: Tab::Files,
            row: 0,
            preview: None,
            scroll: (0, 0),
            quit: false,
            id: 0,
        };
        let work = app.search();
        (app, work)
    }

    fn next_id(&mut self) -> u64 {
        self.id += 1;
        self.id
    }

    fn search(&mut self) -> Work {
        self.results = Load::Waiting;
        self.search_error = None;
        self.selected = 0;
        Work::Search {
            id: self.next_id(),
            query: self.query.clone(),
        }
    }

    fn open(&mut self, name: String) -> Work {
        self.dataset = Some(Load::Waiting);
        self.preview = None;
        self.row = 0;
        Work::Open {
            id: self.next_id(),
            name,
        }
    }

    /// React to something. Returns work to start.
    pub fn update(&mut self, message: Message) -> Option<Work> {
        match message {
            Message::Redraw => {}
            Message::Key(key) => return self.key(key),
            Message::Found { id, found, error } if id == self.id => {
                self.results = Load::Ready(found);
                self.search_error = error;
            }
            Message::Opened { id, result } if id == self.id => {
                self.dataset = Some(Load::from(result));
            }
            Message::Previewed { id, result } if id == self.id => {
                if let Some((_, preview)) = &mut self.preview {
                    *preview = Load::from(result);
                }
            }
            // Late: the user has moved on.
            Message::Found { .. } | Message::Opened { .. } | Message::Previewed { .. } => {}
        }
        None
    }

    fn key(&mut self, key: KeyEvent) -> Option<Work> {
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            self.quit |= key.code == KeyCode::Char('c');
            return None;
        }
        if self.typing {
            return self.type_key(key.code);
        }
        match key.code {
            KeyCode::Char('q') => self.quit = true,
            KeyCode::Char('/') => {
                self.dataset = None;
                self.preview = None;
                self.typing = true;
            }
            _ if self.preview.is_some() => self.preview_key(key.code),
            code if self.dataset.is_some() => return self.dataset_key(code),
            code => return self.results_key(code),
        }
        None
    }

    fn type_key(&mut self, code: KeyCode) -> Option<Work> {
        match code {
            KeyCode::Char(c) => self.query.push(c),
            KeyCode::Backspace => drop(self.query.pop()),
            KeyCode::Enter => {
                self.typing = false;
                return Some(self.search());
            }
            KeyCode::Esc | KeyCode::Down => self.typing = false,
            _ => {}
        }
        None
    }

    fn results_key(&mut self, code: KeyCode) -> Option<Work> {
        let results = self.results.ready().map_or(&[][..], Vec::as_slice);
        match code {
            KeyCode::Enter | KeyCode::Right => {
                let name = results.get(self.selected)?.name.clone();
                self.tab = Tab::Files;
                return Some(self.open(name));
            }
            KeyCode::Esc => self.quit = true,
            code => self.selected = step(self.selected, results.len(), code),
        }
        None
    }

    fn dataset_key(&mut self, code: KeyCode) -> Option<Work> {
        match code {
            KeyCode::Esc | KeyCode::Backspace => {
                self.dataset = None;
                // Whatever was still loading is not wanted any more.
                self.next_id();
                return None;
            }
            KeyCode::Tab | KeyCode::Right => (self.tab, self.row) = (self.tab.step(1), 0),
            KeyCode::BackTab | KeyCode::Left => (self.tab, self.row) = (self.tab.step(2), 0),
            _ => {}
        }
        let shown = self.dataset.as_ref()?.ready()?;
        let rows = match self.tab {
            Tab::Files => shown.files.len(),
            Tab::Columns => shown.columns.len(),
            Tab::Versions => shown.versions.len(),
        };
        if code != KeyCode::Enter {
            self.row = step(self.row, rows, code);
            return None;
        }
        match self.tab {
            Tab::Files => {
                let file = shown.files.get(self.row)?;
                let (path, table) = (file.path.clone(), file.table);
                let pinned = shown.pinned.clone();
                self.preview = Some((path.clone(), Load::Waiting));
                self.scroll = (0, 0);
                Some(Work::Preview {
                    id: self.next_id(),
                    pinned,
                    path,
                    table,
                })
            }
            Tab::Versions => {
                let version = shown.versions.get(self.row)?.version;
                let name = format!("{}@{version}", shown.name);
                self.tab = Tab::Files;
                Some(self.open(name))
            }
            Tab::Columns => None,
        }
    }

    fn preview_key(&mut self, code: KeyCode) {
        let (down, right) = &mut self.scroll;
        match code {
            KeyCode::Esc | KeyCode::Backspace => {
                self.preview = None;
                self.next_id();
            }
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

    /// The keys that do something now.
    pub fn help(&self) -> &'static str {
        if self.typing {
            "Enter search   Esc to the results   Ctrl-C quit"
        } else if self.preview.is_some() {
            "↑↓←→ scroll   Esc back   / search   q quit"
        } else if self.dataset.is_some() {
            match self.tab {
                Tab::Files => "↑↓ choose   Enter first rows   Tab columns   Esc back   q quit",
                Tab::Columns => "↑↓ choose   Tab versions   Esc back   / search   q quit",
                Tab::Versions => "↑↓ choose   Enter open version   Tab files   Esc back   q quit",
            }
        } else {
            "↑↓ choose   Enter open   / search   q quit"
        }
    }
}

/// Move a selection. Stays inside the list.
fn step(at: usize, len: usize, code: KeyCode) -> usize {
    let last = len.saturating_sub(1);
    let to = match code {
        KeyCode::Down | KeyCode::Char('j') => at + 1,
        KeyCode::Up | KeyCode::Char('k') => at.saturating_sub(1),
        KeyCode::PageDown => at + 10,
        KeyCode::PageUp => at.saturating_sub(10),
        KeyCode::Home => 0,
        KeyCode::End => last,
        _ => at,
    };
    to.min(last)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    fn press(app: &mut App, code: KeyCode) -> Option<Work> {
        app.update(Message::Key(KeyEvent::new(code, KeyModifiers::NONE)))
    }

    fn found(name: &str) -> Found {
        Found {
            name: name.into(),
            about: "Flows".into(),
            size: "1.0 MB".into(),
            private: false,
        }
    }

    pub fn shown() -> Shown {
        let file = |path: &str, table| ShownFile {
            path: path.into(),
            size: "10 B".into(),
            rows: "2".into(),
            table,
        };
        let version = |version| ShownVersion {
            version,
            about: "2026-12-23".into(),
            note: "First".into(),
        };
        Shown {
            name: "a.com/x".into(),
            pinned: "did:web:a.com/x@sha256:00".into(),
            heading: "Flows".into(),
            facts: "version 2".into(),
            version: 2,
            versions: vec![version(2), version(1)],
            files: vec![file("a.csv", true), file("README.md", false)],
            columns: vec![("flow".into(), "DOUBLE".into())],
        }
    }

    /// An app with two results, the way it is after its first search.
    pub fn with_results() -> App {
        let (mut app, work) = App::new("flows".into());
        assert_eq!(
            work,
            Work::Search {
                id: 1,
                query: "flows".into()
            }
        );
        let found = vec![found("a.com/x"), found("b.com/y")];
        app.update(Message::Found {
            id: 1,
            found,
            error: None,
        });
        app
    }

    #[test]
    fn typing_a_search() {
        let (mut app, _) = App::new(String::new());
        assert!(app.typing);
        for c in "qa".chars() {
            press(&mut app, KeyCode::Char(c));
        }
        press(&mut app, KeyCode::Backspace);
        assert!(!app.quit, "q is a letter here");
        let work = press(&mut app, KeyCode::Enter);
        assert_eq!(
            work,
            Some(Work::Search {
                id: 2,
                query: "q".into()
            })
        );
        // The answer to the first search comes too late.
        app.update(Message::Found {
            id: 1,
            found: vec![found("old.com/x")],
            error: None,
        });
        assert_eq!(app.results, Load::Waiting);
    }

    #[test]
    fn from_results_to_rows() {
        let mut app = with_results();
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Down);
        assert_eq!(app.selected, 1, "stays on the last");
        press(&mut app, KeyCode::Up);
        let work = press(&mut app, KeyCode::Enter);
        assert_eq!(
            work,
            Some(Work::Open {
                id: 2,
                name: "a.com/x".into()
            })
        );
        assert_eq!(press(&mut app, KeyCode::Enter), None, "still loading");
        app.update(Message::Opened {
            id: 2,
            result: Ok(shown()),
        });

        press(&mut app, KeyCode::Down);
        let work = press(&mut app, KeyCode::Enter).unwrap();
        let expected = Work::Preview {
            id: 3,
            pinned: "did:web:a.com/x@sha256:00".into(),
            path: "README.md".into(),
            table: false,
        };
        assert_eq!(work, expected);
        app.update(Message::Previewed {
            id: 3,
            result: Err("no".into()),
        });
        assert_eq!(
            app.preview,
            Some(("README.md".into(), Load::Failed("no".into())))
        );
        press(&mut app, KeyCode::Down);
        assert_eq!((app.scroll, app.row), ((1, 0), 1));
        press(&mut app, KeyCode::Esc);
        assert!(app.preview.is_none() && app.dataset.is_some());

        press(&mut app, KeyCode::BackTab);
        press(&mut app, KeyCode::Down);
        let work = press(&mut app, KeyCode::Enter);
        assert_eq!(
            work,
            Some(Work::Open {
                id: 5,
                name: "a.com/x@1".into()
            })
        );
        // Leave while it loads; its answer must not bring it back.
        press(&mut app, KeyCode::Esc);
        app.update(Message::Opened {
            id: 5,
            result: Ok(shown()),
        });
        assert!(app.dataset.is_none());
        assert_eq!(app.results.ready().unwrap().len(), 2);
        press(&mut app, KeyCode::Char('q'));
        assert!(app.quit);
    }

    #[test]
    fn nothing_to_choose() {
        let mut app = with_results();
        app.update(Message::Found {
            id: 1,
            found: vec![],
            error: Some("down".into()),
        });
        for code in [KeyCode::Down, KeyCode::End, KeyCode::Enter] {
            assert_eq!(press(&mut app, code), None);
        }
        assert_eq!(app.selected, 0);
        app.update(Message::Key(KeyEvent::new(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
        )));
        assert!(app.quit);
    }
}
