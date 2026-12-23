//! `cache ls` and `cache clear`.

use anyhow::Result;
use igloo_core::Cache;
use serde_json::json;

use crate::cli::{Cache as Args, CacheAction};
use crate::context::Context;
use crate::output::{Align, bytes, count, print, print_json, table};

pub fn run(ctx: &Context, args: Args) -> Result<()> {
    let cache = Cache::new(Cache::default_dir());
    let usage = cache.usage()?;
    let clear = match args.action {
        None | Some(CacheAction::Ls) => {
            if ctx.json {
                return print_json(&json!({
                    "path": cache.root(),
                    "public": { "files": usage.public_files, "bytes": usage.public_bytes },
                    "private": { "files": usage.private_files, "bytes": usage.private_bytes },
                }));
            }
            let row =
                |title: &str, files, size| vec![title.into(), count(files, "file"), bytes(size)];
            let rows = [
                row("Public", usage.public_files, usage.public_bytes),
                row("Private", usage.private_files, usage.private_bytes),
            ];
            let aligns = [Align::Left, Align::Right, Align::Right];
            return print(format!(
                "{}\n{}",
                cache.root().display(),
                table(&aligns, &rows)
            ));
        }
        Some(CacheAction::Clear { private }) => private,
    };
    let (mut files, mut size) = (usage.private_files, usage.private_bytes);
    if clear {
        cache.clear_private()?;
    } else {
        cache.clear_all()?;
        files += usage.public_files;
        size += usage.public_bytes;
    }
    if ctx.json {
        print_json(&json!({ "files": files, "bytes": size }))
    } else {
        print(format!(
            "Deleted {} ({}).",
            count(files, "file"),
            bytes(size)
        ))
    }
}
