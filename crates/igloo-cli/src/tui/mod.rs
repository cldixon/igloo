//! `igloo` alone: datasets, their folders and files, and first rows.
//!
//! [`state`] decides what happens, [`view`] draws it, and this module does the input and output.

mod state;
mod view;

use anyhow::{Result, bail};
use igloo_core::{Instance, api::FileEntry};
use ratatui::crossterm::event::{self, Event};
use tokio::sync::mpsc;

use crate::{
    Context,
    commands::{data::render_preview, day, size},
    output::{bytes, line, paragraph},
};
use state::{App, Contents, Message, Row, Target, Work};

const ROWS: usize = 100;
/// Tables wider than this are cut. The rest can be scrolled to.
const WIDTH: usize = 1000;
/// How much of a file that is no table is shown.
const TEXT: u64 = 64 * 1024;

pub async fn run(ctx: &Context) -> Result<()> {
    // Before the screen is taken over, because it may say how to sign in.
    let instance = ctx.client.instance(None).await?;
    let info = instance.info().await?;

    let (sender, mut messages) = mpsc::unbounded_channel();
    let keys = sender.clone();
    std::thread::spawn(move || {
        while let Ok(event) = event::read() {
            let message = match event {
                Event::Key(key) if key.is_press() => Message::Key(key),
                Event::Resize(..) => Message::Redraw,
                _ => continue,
            };
            if keys.send(message).is_err() {
                break;
            }
        }
    });

    let (mut app, first) = App::new(line(&format!("{} ({})", info.name, instance.address())));
    let start = |work: Work| {
        let (sender, instance) = (sender.clone(), instance.clone());
        tokio::spawn(async move {
            let result = load(&instance, &work.target).await;
            let result = result.map_err(|error| line(&error.to_string()));
            // Nobody listens any more once the user has left.
            let _ = sender.send(Message::Loaded {
                id: work.id,
                result,
            });
        });
    };
    start(first);
    let mut terminal = ratatui::try_init()?;
    let result = loop {
        if let Err(error) = terminal.draw(|frame| view::draw(frame, &mut app)) {
            break Err(error.into());
        }
        let Some(message) = messages.recv().await else {
            break Ok(());
        };
        if let Some(work) = app.update(message) {
            start(work);
        }
        if app.quit {
            break Ok(());
        }
    };
    ratatui::restore();
    result
}

async fn load(instance: &Instance, target: &Target) -> Result<Contents> {
    let (slug, path) = match target {
        Target::Datasets => {
            let datasets = instance.datasets(None).await?;
            let rows = datasets.into_iter().map(|dataset| {
                let access = if dataset.public { "public" } else { "private" };
                let title = dataset.title.as_deref().unwrap_or_default();
                Row {
                    cells: [
                        line(&dataset.slug),
                        format!("{access}, {}", size(dataset.stats.as_ref())),
                        line(title),
                    ],
                    target: Target::Folder(dataset.slug, String::new()),
                }
            });
            return Ok(Contents::Rows(rows.collect()));
        }
        Target::Folder(slug, folder) => {
            let list = instance.dataset(slug).all_files(Some(folder)).await?;
            let name = |path: &str| line(path.strip_prefix(&**folder).unwrap_or(path));
            let folders = list
                .folders
                .unwrap_or_default()
                .into_iter()
                .map(|path| Row {
                    cells: [name(&path), "folder".into(), String::new()],
                    target: Target::Folder(slug.clone(), path),
                });
            let files = list.files.into_iter().map(|file| {
                let FileEntry {
                    path,
                    size,
                    last_modified,
                    ..
                } = file;
                let changed = last_modified.as_deref().map_or(String::new(), day);
                Row {
                    cells: [name(&path), bytes(size), changed],
                    target: Target::File(slug.clone(), path),
                }
            });
            return Ok(Contents::Rows(folders.chain(files).collect()));
        }
        Target::File(slug, path) => (slug, path),
    };
    let handle = instance.dataset(slug);
    match handle.preview(path, ROWS).await {
        Ok(preview) => return Ok(Contents::Text(render_preview(&preview, Some(WIDTH)))),
        Err(error) if error.code() != Some("NotATable") => return Err(error.into()),
        Err(_) => {}
    }
    let file = handle.open().await?.file(path)?;
    let start = file.read_range(0..file.size().min(TEXT)).await?;
    let text = match std::str::from_utf8(&start) {
        Ok(text) => text,
        // The end may have been cut within a letter.
        Err(error) if start.len() - error.valid_up_to() < 4 => {
            std::str::from_utf8(&start[..error.valid_up_to()])?
        }
        Err(_) => bail!("neither a table nor text; use `igloo get`"),
    };
    Ok(Contents::Text(paragraph(text)))
}
