//! `igloo`: work with the datasets of an Igloo instance.

mod cli;
mod commands;
mod mcp;
mod output;
mod progress;
mod prompt;
mod tui;

use std::{io::IsTerminal, process::ExitCode};

use anyhow::Result;
use clap::{CommandFactory, Parser};
use igloo_core::Client;

use cli::{Cli, Command};

/// What commands share.
pub struct Context {
    pub json: bool,
    pub client: Client,
}

/// The command did its work, and the answer is no: a bucket check that failed, for instance.
/// Everything worth saying has been printed.
#[derive(Debug)]
pub struct AnswerIsNo;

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
            // Do not wait for blocking work. 130 is what shells expect after an interrupt.
            std::process::exit(130);
        }
    };
    if !error.is::<AnswerIsNo>() {
        report(&error, json);
    }
    ExitCode::FAILURE
}

/// Messages may quote names and servers, so they are cleaned like everything else.
fn report(error: &anyhow::Error, json: bool) {
    let ours = error.downcast_ref::<igloo_core::Error>();
    let message = output::paragraph(&format!("{error:#}"));
    let hint = ours.and_then(|e| e.hint()).map(output::paragraph);
    if json {
        let mut value = serde_json::json!({
            "error": ours.and_then(|e| e.code()).unwrap_or("Failed"),
            "message": message,
        });
        if let Some(hint) = hint {
            value["hint"] = hint.into();
        }
        output::note(value.to_string());
        return;
    }
    output::note(format!("igloo: {message}"));
    if let Some(hint) = hint {
        output::note(hint);
    }
}

async fn run(cli: Cli) -> Result<()> {
    let mut client = Client::from_env()?;
    if let Some(instance) = cli.global.instance {
        client = client.default_instance(instance);
    }
    let ctx = Context {
        json: cli.global.json,
        client,
    };
    let Some(command) = cli.command else {
        if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
            return output::print(Cli::command().render_help().to_string());
        }
        return tui::run(&ctx).await;
    };
    use commands::{account, bucket, data, manage};
    match command {
        Command::Login(args) => account::login(&ctx, args).await,
        Command::Logout(args) => account::logout(&ctx, args.address).await,
        Command::Whoami => account::whoami(&ctx).await,
        Command::Ls(args) => data::ls(&ctx, args).await,
        Command::Info(args) => data::info(&ctx, args.name).await,
        Command::Head(args) => data::head(&ctx, args).await,
        Command::Query(args) => data::query(&ctx, args).await,
        Command::Get(args) => data::get(&ctx, args).await,
        Command::Open(args) => data::open(&ctx, args.name).await,
        Command::Put(args) => manage::put(&ctx, args).await,
        Command::Share(args) => manage::share(&ctx, args).await,
        Command::Add(args) => manage::add(&ctx, *args).await,
        Command::Edit(args) => manage::edit(&ctx, *args).await,
        Command::Forget(args) => manage::forget(&ctx, args).await,
        Command::Bucket(command) => bucket::run(&ctx, command).await,
        Command::Mcp(args) => mcp::run(ctx.client, args).await,
    }
}
