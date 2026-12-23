//! `igloo tui`: search, then look at a dataset's versions, files, columns and first rows.
//!
//! [`state`] decides what happens, [`view`] draws it, and this module does the input and output.

mod state;
mod view;

use std::{io::IsTerminal, sync::Arc};

use anyhow::{Result, bail};
use igloo_core::{
    Client,
    site::{SearchQuery, SiteClient},
};
use ratatui::crossterm::event::{self, Event};
use tokio::sync::mpsc;

use crate::cli::Tui;
use crate::commands::{cat, search::find_private};
use crate::context::Context;
use crate::output::{line, paragraph};
use state::{App, Found, Message, Shown, Work};

const PREVIEW_ROWS: usize = 100;

pub async fn run(ctx: &Context, args: Tui) -> Result<()> {
    if !std::io::stdout().is_terminal() || !std::io::stdin().is_terminal() {
        bail!("this needs a terminal; `igloo search` and `igloo info` work without one");
    }
    let client = ctx.client().await?;
    // Before the screen is taken over, because it may have something to say.
    let private = find_private(ctx, &SearchQuery::default()).await?;
    let private = Arc::new(private);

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

    let (mut app, first) = App::new(args.query.join(" "));
    let start = |work: Work| {
        let (sender, client, private) = (sender.clone(), client.clone(), private.clone());
        tokio::spawn(async move {
            // Nobody listens any more once the user has left.
            let _ = sender.send(perform(work, &client, &private).await);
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

async fn perform(
    work: Work,
    client: &Client,
    private: &[igloo_core::site::DatasetSummary],
) -> Message {
    match work {
        Work::Search { id, query } => {
            let query = SearchQuery {
                q: (!query.trim().is_empty()).then_some(query),
                limit: Some(100),
                ..Default::default()
            };
            let own = private
                .iter()
                .filter(|dataset| igloo_core::index::matches(dataset, &query))
                .map(|dataset| Found::new(dataset, true));
            let mut found: Vec<_> = own.collect();
            let site = async { SiteClient::from_env()?.search(&query).await }.await;
            let error = match site {
                Ok(results) => {
                    found.extend(
                        results
                            .datasets
                            .iter()
                            .map(|dataset| Found::new(dataset, false)),
                    );
                    None
                }
                Err(error) => Some(line(&error.to_string())),
            };
            Message::Found { id, found, error }
        }
        Work::Open { id, name } => Message::Opened {
            id,
            result: open(client, &name)
                .await
                .map_err(|error| line(&error.to_string())),
        },
        Work::Preview {
            id,
            pinned,
            path,
            table,
        } => Message::Previewed {
            id,
            result: preview(client, &pinned, &path, table)
                .await
                .map_err(|error| line(&error.to_string())),
        },
    }
}

async fn open(client: &Client, name: &str) -> Result<Shown> {
    let dataset = client.resolve(name).await?;
    let versions = client.versions(&dataset, 50).await?;
    Ok(Shown::new(&dataset, &versions))
}

async fn preview(client: &Client, pinned: &str, path: &str, table: bool) -> Result<String> {
    /// Text files larger than this are not worth fetching for a look.
    const MOST: u64 = 1 << 20;
    let dataset = client.resolve(pinned).await?;
    if table {
        return cat::preview(&dataset, path, PREVIEW_ROWS).await;
    }
    let file = dataset.open(path)?;
    if file.size() > MOST {
        bail!("not a table, and too large to show here; use `igloo get`");
    }
    match std::str::from_utf8(&file.read().await?) {
        Ok(text) => Ok(paragraph(text)),
        Err(_) => bail!("neither a table nor text"),
    }
}
