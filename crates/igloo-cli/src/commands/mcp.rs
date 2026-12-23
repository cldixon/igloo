//! `mcp`: hands over to the `igloo-mcp` program.
//!
//! The server is a crate and a program of its own, with a SQL engine inside, so it is started
//! rather than linked. It is looked for next to this program first, then on the `PATH`.

use std::{path::PathBuf, process::Command};

use anyhow::{Context as _, Result};

use crate::cli::Mcp;

pub fn run(args: Mcp) -> Result<()> {
    let name = format!("igloo-mcp{}", std::env::consts::EXE_SUFFIX);
    let beside = std::env::current_exe()
        .ok()
        .map(|own| own.with_file_name(&name));
    let program = beside
        .filter(|path| path.is_file())
        .unwrap_or(PathBuf::from(&name));
    let mut command = Command::new(&program);
    command.args(args.args);
    let missing = "could not start igloo-mcp; install it next to igloo or on the PATH";
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Takes this process's place, so an MCP client talks to it directly.
        Err(command.exec()).context(missing)
    }
    #[cfg(not(unix))]
    {
        let status = command.status().context(missing)?;
        std::process::exit(status.code().unwrap_or(1));
    }
}
