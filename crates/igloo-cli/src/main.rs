//! `igloo`: find, download, verify, publish and share datasets.

mod cli;
mod commands;
mod context;
mod output;
mod progress;
#[cfg(feature = "tui")]
mod tui;

use std::process::ExitCode;

use anyhow::Result;
use clap::Parser;

use cli::{Cli, Command};
use context::Context;

/// The command did its work, and the answer is no: a copy that does not verify, for instance.
/// Everything worth saying has been printed.
#[derive(Debug)]
struct AnswerIsNo;

impl std::fmt::Display for AnswerIsNo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("no")
    }
}
impl std::error::Error for AnswerIsNo {}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let json = cli.global.json;
    let error = tokio::select! {
        result = run(cli) => match result {
            Ok(()) => return ExitCode::SUCCESS,
            Err(error) => error,
        },
        _ = tokio::signal::ctrl_c() => {
            output::note("Stopped.");
            // `run` was dropped, and its temporary files with it. Do not wait for blocking work.
            // 130 is what shells expect after an interrupt.
            std::process::exit(130);
        }
    };
    if error.is::<AnswerIsNo>() {
        return ExitCode::FAILURE;
    }
    // Messages may quote names and server answers.
    let message = output::paragraph(&format!("{error:#}"));
    if json {
        output::note(serde_json::json!({ "error": message }).to_string());
    } else {
        output::note(format!("igloo: {message}"));
    }
    ExitCode::FAILURE
}

async fn run(cli: Cli) -> Result<()> {
    let ctx = Context::new(cli.global)?;
    match cli.command {
        Command::Get(args) => commands::get::run(&ctx, args).await,
        Command::Info(args) => commands::info::info(&ctx, args.name).await,
        Command::Ls(args) => commands::info::ls(&ctx, args.name).await,
        Command::Log(args) => commands::info::log(&ctx, args).await,
        Command::Verify(args) => commands::verify::run(&ctx, args).await,
        Command::Cat(args) => commands::cat::run(&ctx, args).await,
        Command::Search(args) => commands::search::run(&ctx, args).await,
        Command::Publish(args) => commands::publish::run(&ctx, *args).await,
        Command::Edit(args) => commands::edit::edit(&ctx, *args).await,
        Command::Locations(args) => commands::edit::locations(&ctx, *args).await,
        Command::Share(args) => commands::members::share(&ctx, args).await,
        Command::Unshare(args) => commands::members::unshare(&ctx, args).await,
        Command::Members(args) => commands::members::list(&ctx, args).await,
        Command::Mirror(args) => commands::mirror::run(&ctx, args).await,
        Command::Login(args) => commands::account::login(&ctx, args).await,
        Command::Logout(args) => commands::account::logout(&ctx, args).await,
        Command::Whoami(args) => commands::account::whoami(&ctx, args).await,
        Command::Cache(args) => commands::cache::run(&ctx, args),
        #[cfg(feature = "tui")]
        Command::Tui(args) => tui::run(&ctx, args).await,
        Command::Mcp => commands::mcp::run().await,
    }
}
