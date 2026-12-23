//! `mcp`: the server of the `igloo-mcp` crate, in this process.
//!
//! Without the cargo feature `sql` it has no `query` tool, because the SQL engine is several times
//! the size of everything else here. The `igloo-mcp` program has it.

use anyhow::Result;

pub async fn run() -> Result<()> {
    igloo_mcp::serve_stdio(igloo_mcp::Config::from_env().await?).await?;
    Ok(())
}
