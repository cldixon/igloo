//! `igloo-mcp`: the local MCP server on its own. `igloo mcp` runs the same thing.

use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    if let Some(argument) = std::env::args().nth(1) {
        if argument == "--version" {
            println!("igloo-mcp {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        eprintln!(
            "igloo-mcp takes no arguments. It speaks the Model Context Protocol on stdin and \
             stdout, so add it to an MCP client rather than running it by hand."
        );
        return ExitCode::from(2);
    }
    let result = match igloo_mcp::Config::from_env().await {
        Ok(config) => igloo_mcp::serve_stdio(config).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("igloo-mcp: {error}");
            ExitCode::FAILURE
        }
    }
}
